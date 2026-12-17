import "dotenv/config";
import express from "express";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI, ThinkingLevel, Type } from "@google/genai";
import { createServer as createViteServer } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const ttsAi = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  apiVersion: "v1beta",
  httpOptions: {
    headers: {
      "User-Agent": "aistudio-build",
    },
  },
});

const app = express();
app.use(express.json({ limit: "15mb" }));
// Serve static media assets (MP3/MP4) directly via Express with full Range/206 support
app.use(
  "/assets",
  express.static(path.join(__dirname, "public", "assets"), {
    acceptRanges: true,
    maxAge: "1h",
  })
);

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, channel: "@Zidan-mk9um" });
});

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function parseCompactYouTubeCount(raw?: string): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/,/g, "").trim();
  const match = cleaned.match(/(\d+(?:\.\d+)?)\s*(thousand|million|billion|[KMB])?/i);
  if (!match) return null;
  let value = Number(match[1]);
  if (!Number.isFinite(value)) return null;
  const suffix = (match[2] || "").toLowerCase();
  if (suffix === "k" || suffix === "thousand") value *= 1_000;
  else if (suffix === "m" || suffix === "million") value *= 1_000_000;
  else if (suffix === "b" || suffix === "billion") value *= 1_000_000_000;
  return Math.round(value);
}

function parseDurationToSeconds(dur: string | undefined | null): number {
  if (!dur) return 0;
  const parts = dur.trim().split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return 0;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function collectObjectsByKey(
  root: unknown,
  key: string,
  out: Record<string, unknown>[] = []
): Record<string, unknown>[] {
  if (!root || typeof root !== "object") return out;
  const obj = root as Record<string, unknown>;
  if (key in obj && obj[key] && typeof obj[key] === "object") {
    out.push(obj[key] as Record<string, unknown>);
  }
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object") {
      collectObjectsByKey(val, key, out);
    }
  }
  return out;
}

async function fetchLiveYouTubeChannelData(handleUrl = "https://www.youtube.com/@Zidan-mk9um") {
  const cleanBaseUrl = handleUrl.replace(/\/+$/, "");
  const [res, aboutRes, videosRes] = await Promise.all([
    fetch(cleanBaseUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en;q=0.9",
      },
    }),
    fetch(`${cleanBaseUrl}/about`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en,ar;q=0.9",
      },
    }).catch(() => null),
    fetch(`${cleanBaseUrl}/videos`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "en-US,en;q=0.9",
      },
    }).catch(() => null),
  ]);
  if (!res.ok) {
    throw new Error(`تعذر الوصول لصفحة القناة (${res.status})`);
  }
  const html = await res.text();
  const aboutHtml = aboutRes && aboutRes.ok ? await aboutRes.text() : "";
  const videosHtml = videosRes && videosRes.ok ? await videosRes.text() : "";

  const subscriberCount = parseCompactYouTubeCount(
    aboutHtml.match(/"subscriberCountText":"([^"]+)"/)?.[1] ||
      html.match(/"subscriberCountText":\{"simpleText":"([^"]+)"\}/)?.[1]
  );
  const channelVideoCount = parseCompactYouTubeCount(
    aboutHtml.match(/"videoCountText":"([^"]+)"/)?.[1]
  );
  const channelTotalViews = parseCompactYouTubeCount(
    aboutHtml.match(/"viewCountText":"([^"]+)"/)?.[1]
  );

  const channelId =
    html.match(/"externalId":"(UC[^"]+)"/)?.[1] ||
    html.match(/channel_id=(UC[^"&]+)/)?.[1] ||
    "UCZhLNt9Hh8MdouCyEAj4KAA";

  const channelTitle = decodeXmlEntities(
    html.match(/<meta property="og:title" content="([^"]+)"/)?.[1] || "حكايات زيدان"
  );
  const channelDescription = decodeXmlEntities(
    html.match(/<meta property="og:description" content="([^"]+)"/)?.[1] || ""
  );

  // Fetch official YouTube RSS feed for real recent videos + views
  const rssRes = await fetch(
    `https://www.youtube.com/feeds/videos.xml?channel_id=${channelId}`,
    {
      headers: {
        "User-Agent": "Mozilla/5.0",
      },
    }
  );

  const recentVideos: {
    videoId: string;
    title: string;
    published: string;
    views: number;
    url: string;
    isShort: boolean;
  }[] = [];

  if (rssRes.ok) {
    const rss = await rssRes.text();
    const entryMatches = rss.matchAll(/<entry>([\s\S]*?)<\/entry>/g);
    for (const m of entryMatches) {
      const block = m[1];
      const videoId = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1] || "";
      const title = decodeXmlEntities(
        block.match(/<title>([^<]+)<\/title>/)?.[1] || ""
      );
      const published = block.match(/<published>([^<]+)<\/published>/)?.[1] || "";
      const views = Number(
        block.match(/<media:statistics views="(\d+)"/)?.[1] || "0"
      );
      const linkHref =
        block.match(/<link rel="alternate" href="([^"]+)"/)?.[1] ||
        `https://www.youtube.com/watch?v=${videoId}`;

      if (videoId && title) {
        recentVideos.push({
          videoId,
          title,
          published,
          views,
          url: linkHref,
          isShort:
            linkHref.includes("/shorts/") ||
            title.toLowerCase().includes("#shorts"),
        });
      }
    }
  }

  // Parse long-form /videos tab to calculate monetization-eligible long-form views & calibrated watch hours
  let longFormVideoCount: number | null = null;
  let longFormTotalViews: number | null = null;
  let shortsTotalViews: number | null = null;
  let estimatedWatchHours: number | null = null;

  try {
    const videosInitMatch = videosHtml.match(/var ytInitialData = (\{.*?\});<\/script>/s);
    if (videosInitMatch) {
      const videosInit = JSON.parse(videosInitMatch[1]);
      const rssViewMap = new Map(recentVideos.map((v) => [v.videoId, v.views]));
      const lockups = collectObjectsByKey(videosInit, "lockupViewModel");
      const seenLongIds = new Set<string>();
      let longViewsSum = 0;
      let compMaxSec = 0;
      let regMaxSec = 0;

      for (const l of lockups) {
        const vidId = typeof l.contentId === "string" ? l.contentId : "";
        if (!vidId || seenLongIds.has(vidId)) continue;
        seenLongIds.add(vidId);

        const metaRows =
          ((
            (l.metadata as Record<string, unknown> | undefined)
              ?.lockupMetadataViewModel as Record<string, unknown> | undefined
          )?.metadata as Record<string, unknown> | undefined)
            ?.contentMetadataViewModel as Record<string, unknown> | undefined;
        const rows = Array.isArray(metaRows?.metadataRows)
          ? (metaRows?.metadataRows as Record<string, unknown>[])
          : [];
        const parts: string[] = [];
        for (const r of rows) {
          const mp = Array.isArray(r.metadataParts)
            ? (r.metadataParts as Record<string, unknown>[])
            : [];
          for (const p of mp) {
            const label =
              (typeof p.accessibilityLabel === "string" && p.accessibilityLabel) ||
              (typeof (p.text as Record<string, unknown> | undefined)?.content === "string"
                ? ((p.text as Record<string, unknown>).content as string)
                : "");
            if (label) parts.push(label);
          }
        }
        const viewsTxt = parts.find((p) => /view/i.test(p)) || "";
        const badges = collectObjectsByKey(l, "thumbnailBadgeViewModel");
        const durTxt = badges
          .map((b) => (typeof b.text === "string" ? b.text : ""))
          .find((t) => /^\d+:\d+(:\d+)?$/.test(t));
        const views = rssViewMap.get(vidId) ?? (parseCompactYouTubeCount(viewsTxt) || 0);
        const sec = parseDurationToSeconds(durTxt);

        longViewsSum += views;
        if (sec >= 2400) compMaxSec += views * sec;
        else regMaxSec += views * sec;
      }

      if (seenLongIds.size > 0) {
        longFormVideoCount = seenLongIds.size;
        longFormTotalViews = longViewsSum;
        if (channelTotalViews !== null) {
          shortsTotalViews = Math.max(0, channelTotalViews - longViewsSum);
        }
        // Calibrated using real YouTube Studio retention (~13.1% AVD on 45-54m compilations + ~32% AVD on regular long videos)
        estimatedWatchHours = Math.round(
          (compMaxSec * 0.131 + regMaxSec * 0.32) / 3600
        );
      }
    }
  } catch {
    // Keep optional fields null if YouTube markup changes
  }

  return {
    channelId,
    channelTitle,
    channelDescription,
    channelUrl: cleanBaseUrl,
    fetchedAt: new Date().toISOString(),
    subscriberCount,
    channelVideoCount,
    channelTotalViews,
    longFormVideoCount,
    longFormTotalViews,
    shortsTotalViews,
    estimatedWatchHours,
    recentVideos: recentVideos.slice(0, 15),
  };
}

// 0. Lightweight live YouTube RSS list (no AI quota consumed)
app.get("/api/youtube-recent", async (_req, res) => {
  try {
    const liveData = await fetchLiveYouTubeChannelData("https://www.youtube.com/@Zidan-mk9um");
    res.json({
      recentVideos: liveData.recentVideos,
      subscriberCount: liveData.subscriberCount,
      channelVideoCount: liveData.channelVideoCount,
      channelTotalViews: liveData.channelTotalViews,
      longFormVideoCount: liveData.longFormVideoCount,
      longFormTotalViews: liveData.longFormTotalViews,
      shortsTotalViews: liveData.shortsTotalViews,
      estimatedWatchHours: liveData.estimatedWatchHours,
    });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "تعذر جلب قائمة فيديوهات القناة.",
    });
  }
});

// 1. Live Channel Audit: Fetches real @Zidan-mk9um YouTube channel + RSS & diagnoses Pros, Cons, Fixes
app.post("/api/channel-audit", async (req, res) => {
  try {
    const {
      subscribersInput,
      watchHoursInput,
    } = (req.body || {}) as {
      subscribersInput?: number;
      watchHoursInput?: number;
    };

    const liveData = await fetchLiveYouTubeChannelData("https://www.youtube.com/@Zidan-mk9um");
    const effectiveSubs = liveData.subscriberCount ?? subscribersInput;
    const effectiveWatchHours = liveData.estimatedWatchHours ?? watchHoursInput;
    const totalRecentViews = liveData.recentVideos.reduce(
      (sum, v) => sum + v.views,
      0
    );
    const sortedByViews = [...liveData.recentVideos].sort(
      (a, b) => b.views - a.views
    );
    const topVideo = sortedByViews[0];

    const videosSummary = liveData.recentVideos
      .map(
        (v, i) =>
          `${i + 1}. "${v.title}" (${v.isShort ? "شورتس" : "فيديو طويل"}) | المشاهدات: ${v.views} | تاريخ النشر: ${v.published}`
      )
      .join("\n");

    const prompt = `
أنت خبير نمو قنوات يوتيوب واستراتيجي محتوى تاريخي. قمت الآن بالدخول فعلياً إلى قناة "حكايات زيدان" (@Zidan-mk9um) وجلبت البيانات الحقيقية المباشرة التالية من القناة:

- اسم القناة: ${liveData.channelTitle}
- معرف القناة: ${liveData.channelId}
- الوصف الحالي للقناة:
${liveData.channelDescription}
${effectiveSubs !== undefined ? `- المشتركون الحاليون الفعليون: ${effectiveSubs}` : ""}
${liveData.channelVideoCount !== null ? `- إجمالي فيديوهات القناة: ${liveData.channelVideoCount}` : ""}
${liveData.channelTotalViews !== null ? `- إجمالي مشاهدات القناة التراكمي: ${liveData.channelTotalViews}` : ""}
${liveData.longFormTotalViews !== null ? `- مشاهدات الفيديوهات الطويلة (المولّدة لساعات الربح): ${liveData.longFormTotalViews} عبر ${liveData.longFormVideoCount} فيديو طويل` : ""}
${liveData.shortsTotalViews !== null ? `- مشاهدات الشورتس التقديرية (مسار 10M/90 يوم): ${liveData.shortsTotalViews}` : ""}
${effectiveWatchHours !== undefined ? `- ساعات المشاهدة العلنية التقديرية المعايرة للربح: ${effectiveWatchHours} ساعة` : ""}

أحدث الفيديوهات والشورتس المنشورة فعلياً على القناة مع المشاهدات وتواريخ النشر الدقيقة:
${videosSummary}

المطلوب تحليل دقيق وصادق ومستند 100% إلى العناوين والأرقام وتواريخ النشر الفعلية أعلاه مع التركيز على التقدم نحو شروط الربح (500 مشترك / 3,000 ساعة للمرحلة الأولى، و1,000 مشترك / 4,000 ساعة للربح الكامل من الإعلانات):
1. overallSummary: خلاصة تشخيصية لحالة القناة الحالية وموقفها من شروط الربح الآن.
2. pros: قائمة من 4 إلى 5 إيجابيات حقيقية موجودة بالفعل في القناة استناداً للأرقام الحية أعلاه.
3. cons: قائمة من 4 إلى 5 سلبيات أو فرص ضائعة فعلية مرصودة في القناة، مع ذكر الدليل الفعلي من الفيديوهات المنشورة (evidenceFromChannel) وطريقة معالجة كل سلبية عملياً خطوة بخطوة (howToFix).
4. next7DaysPriority: الأولوية رقم 1 للأيام السبعة القادمة لتسريع الوصول للربح (ساعات المشاهدة + 500 ثم 1,000 مشترك).
`;

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: ["overallSummary", "pros", "cons", "next7DaysPriority"],
          properties: {
            overallSummary: { type: Type.STRING },
            pros: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            cons: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                required: ["issue", "evidenceFromChannel", "howToFix"],
                properties: {
                  issue: { type: Type.STRING },
                  evidenceFromChannel: { type: Type.STRING },
                  howToFix: { type: Type.STRING },
                },
              },
            },
            next7DaysPriority: { type: Type.STRING },
          },
        },
      },
    });

    const aiAudit = JSON.parse((response.text ?? "{}").trim());

    res.json({
      ...liveData,
      recentVideos: Array.isArray(liveData.recentVideos)
        ? liveData.recentVideos
        : [],
      totalRecentViews,
      topVideoTitle: topVideo?.title || "",
      topVideoViews: topVideo?.views || 0,
      overallSummary:
        typeof aiAudit.overallSummary === "string"
          ? aiAudit.overallSummary
          : "",
      pros: Array.isArray(aiAudit.pros) ? aiAudit.pros : [],
      cons: Array.isArray(aiAudit.cons) ? aiAudit.cons : [],
      next7DaysPriority:
        typeof aiAudit.next7DaysPriority === "string"
          ? aiAudit.next7DaysPriority
          : "",
    });
  } catch (err: unknown) {
    console.error("Live Channel Audit Error:", err);
    const message =
      err instanceof Error ? err.message : "تعذر فحص القناة مباشرة في الوقت الحالي.";
    res.status(500).json({ error: message });
  }
});

function ensureWavBuffer(rawBuf: Buffer, mimeType: string): Buffer {
  // If already RIFF/WAVE, extract clean fmt + PCM data and strip trailing metadata (e.g. C2PA)
  // so every browser <audio> element and AudioContext decodes cleanly with exact duration.
  if (
    rawBuf.length >= 44 &&
    rawBuf.subarray(0, 4).toString("ascii") === "RIFF" &&
    rawBuf.subarray(8, 12).toString("ascii") === "WAVE"
  ) {
    let sampleRate = 24000;
    let numChannels = 1;
    let bitsPerSample = 16;
    let audioFormat = 1;
    let dataStart = -1;
    let dataSize = 0;

    let off = 12;
    while (off + 8 <= rawBuf.length) {
      const id = rawBuf.subarray(off, off + 4).toString("ascii");
      const sz = rawBuf.readUInt32LE(off + 4);
      const bodyStart = off + 8;
      if (id === "fmt " && bodyStart + 16 <= rawBuf.length) {
        audioFormat = rawBuf.readUInt16LE(bodyStart);
        numChannels = rawBuf.readUInt16LE(bodyStart + 2) || 1;
        sampleRate = rawBuf.readUInt32LE(bodyStart + 4) || 24000;
        bitsPerSample = rawBuf.readUInt16LE(bodyStart + 14) || 16;
      } else if (id === "data") {
        dataStart = bodyStart;
        dataSize = Math.min(sz, Math.max(0, rawBuf.length - bodyStart));
        break;
      }
      off = bodyStart + sz + (sz % 2);
    }

    if (audioFormat === 1 && dataStart >= 0 && dataSize > 0) {
      const blockAlign = Math.max(2, (numChannels * bitsPerSample) / 8);
      const alignedSize = dataSize - (dataSize % blockAlign);
      const byteRate = sampleRate * blockAlign;
      const cleanHeader = Buffer.alloc(44);
      cleanHeader.write("RIFF", 0, "ascii");
      cleanHeader.writeUInt32LE(36 + alignedSize, 4);
      cleanHeader.write("WAVE", 8, "ascii");
      cleanHeader.write("fmt ", 12, "ascii");
      cleanHeader.writeUInt32LE(16, 16);
      cleanHeader.writeUInt16LE(1, 20);
      cleanHeader.writeUInt16LE(numChannels, 22);
      cleanHeader.writeUInt32LE(sampleRate, 24);
      cleanHeader.writeUInt32LE(byteRate, 28);
      cleanHeader.writeUInt16LE(blockAlign, 32);
      cleanHeader.writeUInt16LE(bitsPerSample, 34);
      cleanHeader.write("data", 36, "ascii");
      cleanHeader.writeUInt32LE(alignedSize, 40);
      return Buffer.concat([
        cleanHeader,
        rawBuf.subarray(dataStart, dataStart + alignedSize),
      ]);
    }
    return rawBuf;
  }

  const rateMatch = mimeType.match(/rate=(\d+)/i);
  const sampleRate = rateMatch ? Number(rateMatch[1]) : 24000;
  const numChannels = 1;
  const bitsPerSample = 16;
  const byteRate = (sampleRate * numChannels * bitsPerSample) / 8;
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const dataSize = rawBuf.length - (rawBuf.length % blockAlign);

  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(numChannels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, rawBuf.subarray(0, dataSize)]);
}

// 2. Arabic Male Storyteller TTS Generation (Video 16:9 vs Shorts 9:16)
app.post("/api/tts", async (req, res) => {
  try {
    const {
      text,
      voiceName = "Puck",
      formatType = "video",
      dramaticMode = false,
      useVoiceDesign = true,
      customStyle,
    } = req.body as {
      text: string;
      voiceName?: string;
      formatType?: "video" | "shorts";
      dramaticMode?: boolean;
      useVoiceDesign?: boolean;
      customStyle?: string;
    };

    if (!text || !text.trim()) {
      res.status(400).json({ error: "النص الصوتي مطلوب لتوليد الصوت." });
      return;
    }

    const validVoices = ["Charon", "Fenrir", "Puck", "Kore", "Zephyr"];
    const selectedVoice = validVoices.includes(voiceName) ? voiceName : "Puck";

    const defaultStyle =
      formatType === "shorts"
        ? "Warm, energetic, cheerful Egyptian-Arabic male storyteller in a crisp medium tenor-baritone voice with smiling broadcast clarity, brisk ~130 wpm momentum, expressive curiosity on the opening hook, and tight natural pauses."
        : "Warm, energetic, friendly Egyptian-Arabic male storyteller in a crisp medium tenor-baritone broadcast voice with natural Cairo-Egyptian conversational warmth, lively ~125 wpm pacing, expressive rising curiosity on questions, and clean brief pauses before historical reveals.";

    const preferFlagshipTts = dramaticMode || useVoiceDesign;
    const primaryModel = preferFlagshipTts
      ? "gemini-3.8-flash-tts"
      : "gemini-3.8-flash-lite-tts";
    const fallbackModel = preferFlagshipTts
      ? "gemini-3.8-flash-lite-tts"
      : "gemini-3.8-flash-tts";

    const stylePrompt = customStyle?.trim() || defaultStyle;
    const candidateModels = [primaryModel, fallbackModel];

    let response;
    let modelUsed = primaryModel;
    let lastError: unknown;
    let sawQuotaExceeded = false;

    for (const candidateModel of candidateModels) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          response = await ttsAi.models.generateContent({
            model: candidateModel,
            contents: [
              {
                role: "user",
                parts: [
                  {
                    text: text.trim(),
                    speechMetadata: {
                      style: stylePrompt,
                    },
                  },
                ],
              },
            ],
            config: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: {
                    voiceName: selectedVoice,
                  },
                },
              },
            },
          });
          modelUsed = candidateModel;
          break;
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);
          const isDailyQuota =
            msg.includes("PerDay") ||
            msg.includes("free_tier") ||
            msg.includes("RESOURCE_EXHAUSTED") ||
            msg.includes("429");
          const isTransient = msg.includes("503") || msg.includes("UNAVAILABLE");

          if (isDailyQuota) {
            sawQuotaExceeded = true;
            // Do not sleep/retry on the same exhausted model; move immediately to fallbackModel
            break;
          }
          if (isTransient && attempt === 0) {
            await new Promise((r) => setTimeout(r, 700));
            continue;
          }
          break;
        }
      }
      if (response) break;
    }

    if (!response) {
      if (sawQuotaExceeded) {
        res.status(429).json({
          error:
            "تم الوصول للحد اليومي المجاني (Free Tier) لخدمة التوليد الصوتي على هذا المفتاح. يمكنك اختيار مفتاح مفعّل الفوترة من Settings > Secrets لزيادة الحصة، أو استخدام التجميع المحلي للمقاطع المتوفرة / مسجل الميكروفون.",
        });
        return;
      }
      throw lastError instanceof Error
        ? lastError
        : new Error("تعذر الاتصال بخدمة التوليد الصوتي.");
    }

    let base64Audio: string | undefined;
    let rawMimeType = "audio/wav";

    for (const part of response.candidates?.[0]?.content?.parts ?? []) {
      if (part.inlineData?.data) {
        base64Audio = part.inlineData.data;
        rawMimeType = part.inlineData.mimeType || "audio/wav";
        break;
      }
    }

    if (!base64Audio) {
      res.status(502).json({
        error: "لم يتم إرجاع بيانات صوتية من النموذج. حاول تقصير النص أو المحاولة مجدداً.",
      });
      return;
    }

    const rawBuf = Buffer.from(base64Audio, "base64");
    const wavBuf = ensureWavBuffer(rawBuf, rawMimeType);

    res.json({
      audioBase64: wavBuf.toString("base64"),
      mimeType: "audio/wav",
      voiceName: selectedVoice,
      formatType,
      modelUsed,
    });
  } catch (err: unknown) {
    console.error("TTS Error:", err);
    const rawMsg =
      err instanceof Error ? err.message : "حدث خطأ أثناء توليد الصوت بالذكاء الاصطناعي.";
    const cleanMsg =
      rawMsg.includes("429") || rawMsg.includes("RESOURCE_EXHAUSTED")
        ? "تم الوصول للحد اليومي المجاني (Free Tier) لخدمة التوليد الصوتي. يمكنك ترقية المفتاح من Settings > Secrets لزيادة الحصة."
        : rawMsg;
    res.status(500).json({ error: cleanMsg });
  }
});

// 2b. Analyze User's Personal Voice Recording & Extract Custom Voice Design Profile
app.post("/api/analyze-voice-style", async (req, res) => {
  try {
    const {
      audioBase64,
      mimeType = "audio/wav",
      localAssetPath,
    } = (req.body || {}) as {
      audioBase64?: string;
      mimeType?: string;
      localAssetPath?: string;
    };

    let resolvedBase64 = audioBase64?.trim() || "";
    let resolvedMime = mimeType || "audio/wav";

    if (!resolvedBase64 && localAssetPath) {
      // Allow reading only files strictly inside public/assets/aistudio/
      const fileName = path.basename(localAssetPath);
      const safePath = path.join(
        __dirname,
        "public",
        "assets",
        "aistudio",
        fileName
      );
      const fileBuf = await fs.readFile(safePath);
      resolvedBase64 = fileBuf.toString("base64");
      resolvedMime = fileName.endsWith(".mp3")
        ? "audio/mp3"
        : fileName.endsWith(".webm")
          ? "audio/webm"
          : "audio/wav";
    }

    if (!resolvedBase64) {
      res.status(400).json({
        error: "يرجى إرفاق ملف صوتي أو تسجيل الميكروفون لتحليل نبرة الصوت.",
      });
      return;
    }

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: {
        parts: [
          {
            inlineData: {
              mimeType: resolvedMime,
              data: resolvedBase64,
            },
          },
          {
            text: `Listen carefully to this Arabic male speaker's voice recording. Analyze every vocal attribute so a Text-to-Speech Voice Design model can closely mirror his delivery style, register, warmth, and cadence across future Arabic historical documentaries and YouTube Shorts:
1. voiceName: Choose the single closest Gemini TTS base voice from ("Charon", "Fenrir", "Puck") — pick "Charon" for calm, deep, warm baritone documentary storytelling; "Fenrir" for heavier resonant authority; "Puck" for brisk high-energy delivery.
2. stylePrompt: Write a rich, highly specific English speechMetadata.style prompt (45-65 words) capturing exact vocal pitch range, chest resonance, warmth, accent nuance (e.g. Egyptian-tinged Fusha), exact pacing (~WPM), breath/pause habits between phrases, inflection drops, and quiet suspenseful emphasis.
3. profileSummaryAr: Summarize the extracted vocal profile cleanly in Arabic (2 sentences) for the user UI.
4. pacingWpm: Estimated words-per-minute range (e.g. "105-115 كلمة/دقيقة").`,
          },
        ],
      },
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: [
            "voiceName",
            "stylePrompt",
            "profileSummaryAr",
            "pacingWpm",
          ],
          properties: {
            voiceName: { type: Type.STRING },
            stylePrompt: { type: Type.STRING },
            profileSummaryAr: { type: Type.STRING },
            pacingWpm: { type: Type.STRING },
          },
        },
      },
    });

    const parsed = JSON.parse((response.text ?? "{}").trim());
    const validBase = ["Charon", "Fenrir", "Puck"];
    const voiceName = validBase.includes(parsed.voiceName)
      ? parsed.voiceName
      : "Charon";

    res.json({
      voiceName,
      stylePrompt:
        parsed.stylePrompt ||
        "Warm, calm, intimate Egyptian-Arabic male storyteller in a natural medium-low baritone chest voice with measured ~110 wpm documentary pacing and thoughtful pauses before reveals.",
      profileSummaryAr:
        parsed.profileSummaryAr ||
        "نبرة باريتون دافئة وهادئة بلكنة عربية مصرية طبيعية وإيقاع سرد متزن مع وقفات تشويق مدروسة.",
      pacingWpm: parsed.pacingWpm || "105-115 كلمة/دقيقة",
    });
  } catch (err: unknown) {
    console.error("Analyze Voice Style Error:", err);
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "تعذر تحليل نبرة الصوت من الملف المرفق.",
    });
  }
});

const VIDEO_3D_CATALOG: Record<string, string> = {
  // مشاهد إضافية مخصصة للإنتاجات الجديدة
  bonus_desert_sphinx_night: "تمثال الحارس الفرعوني تحت سماء النجوم والرمال حديث سينمائي",
  bonus_silk_caravan_moon: "قافلة الحرير والمخطوطات تحت الهلال في الصحراء حديث سينمائي",
  bonus_nilometer_sanctuary: "مقياس النيل الأثري والأعمدة المضيئة حديث سينمائي",
  bonus_abbasid_courtyard_fountain: "فناء الديوان العباسي والنافورة المثمنة حديث سينمائي",
  // بردية وادي الجرف (11)
  giza_cover_khufu_harbor: "ميناء الجيزة الذهبي والهرم الأكبر عند الغروب حديث سينمائي",
  giza_s1_merer_papyrus_lamp: "بردية المفتش مرر ومصباح الزيت الفرعوني حديث سينمائي",
  giza_s2_tura_quarry_blocks: "محاجر طرة الجيرية البيضاء وكتل البناء حديث سينمائي",
  giza_s3_royal_scribe_archive: "أرشيف الكتبة الملكي وأعمدة اللوتس حديث سينمائي",
  giza_s4_nile_flood_barges: "مراكب الأرز الهندسية في ذروة فيضان النيل حديث سينمائي",
  giza_s5_star_alignment_plumb: "رصد النجوم القطبية والشاقول فوق قاعدة الهرم حديث سينمائي",
  giza_s6_vizier_red_seal: "المرسوم الملكي للوزير والختم الأحمر حديث سينمائي",
  giza_s7_workers_city_walls: "مدينة العمال التاريخية والأسوار المضيئة ليلاً حديث سينمائي",
  giza_s8_pyramid_ramps_granite: "المنحدرات الصاعدة وعوارض الجرانيت الضخمة حديث سينمائي",
  giza_s9_red_sea_cave_seal: "كهف وادي الجرف المغلق عند البحر الأحمر حديث سينمائي",
  giza_s10_eternal_pyramid_dawn: "شروق الشمس الذهبي فوق قمة الهرم الأكبر حديث سينمائي",
  // القلعة الصامدة (11)
  siege_cover_mountain_fortress: "القلعة الجبلية المحاصرة تحت نار المجانيق حديث سينمائي",
  siege_s1_night_torch_battlements: "أسوار القلعة الشاهقة والمشاعل وسط العاصفة حديث سينمائي",
  siege_s2_water_vibration_map: "طاولة الخرائط وأوعية الماء لكشف الأنفاق حديث سينمائي",
  siege_s3_underground_spring_vault: "البئر الجرانيتية والنبع الجوفي العميق حديث سينمائي",
  siege_s4_mountain_supply_mules: "قوافل التموين الليلية في الممرات الجبلية حديث سينمائي",
  siege_s5_frozen_river_camp: "معسكر الحصار وسط الشتاء القارس والضفاف المتجمدة حديث سينمائي",
  siege_s6_naval_blockade_fire: "أسطول الحصار البحري والسهام المشتعلة حديث سينمائي",
  siege_s7_bread_feast_ploy: "أروقة القلعة ومائدة خدعة الدقيق والخبز حديث سينمائي",
  siege_s8_broken_seal_betrayal: "رسالة الخيانة بالختم المكسور والخنجر حديث سينمائي",
  siege_s9_gate_ambush_trap: "مصيدة البوابة الحديدية والكمين المعاكس حديث سينمائي",
  siege_s10_citadel_victory_sunrise: "شروق النصر الذهبي فوق أبراج القلعة الصامدة حديث سينمائي",
  // بيت الحكمة (11)
  hikma_cover_burning_wisdom: "قبة بيت الحكمة في بغداد وقت العاصفة حديث سينمائي",
  hikma_s1_tigris_lantern_dusk: "قوارب دجلة وقناديل بغداد وقت الغسق حديث سينمائي",
  hikma_s2_golden_shelves_hall: "أرفف الياقوت والمخطوطات المذهبة في بغداد حديث سينمائي",
  hikma_s3_brass_armillary_dome: "المرصد البغدادي والكرة السماوية النحاسية حديث سينمائي",
  hikma_s4_rescue_cipher_scrolls: "شموع ورسائل إنقاذ المخطوطات النادرة حديث سينمائي",
  hikma_s5_midnight_book_caravan: "قافلة تهريب صناديق الكتب في جوف الليل حديث سينمائي",
  hikma_s6_catapults_baghdad_wall: "دك أسوار بغداد بالمنجنيق وكرات النفط حديث سينمائي",
  hikma_s7_black_ink_tigris: "مياه دجلة الداكنة بالحبر والمخطوطات الطافية حديث سينمائي",
  hikma_s8_mediterranean_scholar_ships: "سفن العلم الناجية تبحر نحو الغرب فجراً حديث سينمائي",
  hikma_s9_maragheh_observatory_rise: "أقواس مرصد مراغة ونهضة العلم الجديدة حديث سينمائي",
  hikma_s10_immortal_light_legacy: "الكتاب العلمي الخالد يشع ذهباً عند الفجر حديث سينمائي",
  // قصور الأندلس (11)
  andalus_cover_alhambra_intrigue: "فناء قصر الحمراء والبركة العاكسة في الأندلس حديث سينمائي",
  andalus_s1_cordoba_sunset_arches: "أقواس قرطبة المزدوجة وقت الأصيل والظلال حديث سينمائي",
  andalus_s2_coded_poem_desk: "قصيدة الخيانة المشفرة على مكتب التحقيق حديث سينمائي",
  andalus_s3_candle_invisible_ink: "كشف الحبر السري فوق لهب الشمعة الأندلسية حديث سينمائي",
  andalus_s4_new_moon_tide_chart: "هلال القمر الجديد ومخطط المد والجزر البحري حديث سينمائي",
  andalus_s5_decoy_gold_convoy: "قافلة التمويه بالمشاعل في الوادي الأندلسي حديث سينمائي",
  andalus_s6_green_lantern_tower: "برج الساحل وإشارة الفانوس الأخضر الخداعية حديث سينمائي",
  andalus_s7_harbor_iron_chains: "السلاسل الحديدية المشدودة في مدخل الخليج حديث سينمائي",
  andalus_s8_andalus_sea_fire: "نيران المنجنيق والأسطول المحاصر في الخليج حديث سينمائي",
  andalus_s9_fleeing_galleons_mist: "تشتت الأسطول المهاجم وسط ضباب الفجر حديث سينمائي",
  andalus_s10_dawn_pen_victory: "شمس الصباح فوق أروقة الأندلس المنتصرة حديث سينمائي",
};

const SHORTS_3D_CATALOG: Record<string, string> = {
  short_cairo_cover_banquet: "وليمة قلعة القاهرة بالشموع والمشاعل حديث سينمائي",
  short_cairo_s1_sultan_ledger: "قاعة السلطان وقائمة المحتكرين حديث سينمائي",
  short_cairo_s2_grain_vault_open: "فتح مخزن القمح المصفح بالحديد حديث سينمائي",
  short_cairo_s3_cairo_minarets_dawn: "فجر النجاة فوق مآذن القاهرة المملوكية حديث سينمائي",
  short_pharaoh_cover_seal_door: "الباب الهيروغليفي المختوم بالذهب حديث سينمائي",
  short_pharaoh_s1_torch_colonnade: "رواق الأعمدة الفرعونية وضوء الشعلة حديث سينمائي",
  short_pharaoh_s2_stone_gear_lock: "تروس القفل الحجرية المتحركة في الجدار حديث سينمائي",
  short_pharaoh_s3_falling_sand_trap: "شلال الرمال الذهبية في الحجرة الأثرية حديث سينمائي",
  short_cavalry_cover_dune_riders: "فرسان الصحراء يشقون الكثبان الذهبية حديث سينمائي",
  short_cavalry_s1_night_strategy_tent: "خيمة القائد وخطة الحرب الليلية حديث سينمائي",
  short_cavalry_s2_crimson_dust_wall: "جدار العاصفة الرملية القرمزية حديث سينمائي",
  short_cavalry_s3_dawn_cavalry_banners: "رايات الفرسان المنتصرين عند الشروق حديث سينمائي",
  short_book_cover_alhambra_lantern: "فانوس بغداد والمخطوطة المحرمة ليلاً حديث سينمائي",
  short_book_s1_iron_cellar_gate: "باب القبو الخشبي المصفح في الظلام حديث سينمائي",
  short_book_s2_banu_musa_gears: "التروس النحاسية وآلات بني موسى الهندسية حديث سينمائي",
  short_book_s3_westward_crescent_dawn: "إشراقة المخطوطة في أفق الغرب فجراً حديث سينمائي",
};

// 3. Generate Complete Historical Script (10-minute 10-scene program for video, 3-scene fast pace for shorts, unique 3D scene per slot)
app.post("/api/generate-script", async (req, res) => {
  try {
    const {
      topic,
      formatType = "video",
      targetPlatform = "youtube",
      era = "التاريخ المصري والإسلامي",
      tone = "تشويقي وثائقي",
      targetMinutes,
      existingTitles = [],
      existingCoverKeys = [],
      existingUsedImageKeys = [],
    } = req.body as {
      topic: string;
      formatType?: "video" | "shorts";
      targetPlatform?: "youtube" | "tiktok";
      era?: string;
      tone?: string;
      targetMinutes?: number;
      existingTitles?: string[];
      existingCoverKeys?: string[];
      existingUsedImageKeys?: string[];
    };

    if (!topic || !topic.trim()) {
      res.status(400).json({ error: "يرجى إدخال موضوع القصة التاريخية." });
      return;
    }

    const isShorts = formatType === "shorts";
    const isTikTok = isShorts && targetPlatform === "tiktok";
    const resolvedMinutes = isShorts ? 1 : Math.max(5, Math.min(15, targetMinutes || 10));

    const catalog = isShorts ? SHORTS_3D_CATALOG : VIDEO_3D_CATALOG;
    const availableKeys = Object.keys(catalog);
    const globallyUsed = new Set<string>(
      Array.isArray(existingUsedImageKeys) ? existingUsedImageKeys : []
    );
    const freshUnusedKeys = availableKeys.filter((k) => !globallyUsed.has(k));

    const validMotions = [
      "zoom_in",
      "zoom_out",
      "pan_right",
      "pan_left",
      "cinematic_drift",
    ];
    const validAtmospheres = ["gold_motes", "embers", "sand_dust", "night_mist"];

    const sceneCountInstruction = isTikTok
      ? "Exactly 4 fast-paced vertical documentary scenes totaling 65-75 seconds (strictly MORE than 60 seconds / 1 full minute for TikTok rewards eligibility: ~150-170 total spoken Arabic words including the hook: Scene 1: 00:04-00:20, Scene 2: 00:20-00:38, Scene 3: 00:38-00:54, Scene 4: 00:54-01:10 shocking twist + legacy + bridge CTA telling viewers to search on YouTube for @Zidan-mk9um). NEVER say 'الفيديو المرتبط أسفل الشاشة' or mention '#shorts'. estimatedDuration MUST be \"01:08\"."
      : isShorts
        ? "Exactly 3 fast-paced scenes totaling 45-58 seconds (Scene 1: 0:04-0:18 explosive continuation, Scene 2: 0:18-0:36 core mystery/climax, Scene 3: 0:36-0:52 shocking twist + subscribe/related video CTA)."
        : `Exactly 10 rich documentary chapters/scenes totaling ${resolvedMinutes}:00 minutes (approx. 55-60 seconds and 115-135 rich Arabic words per scene so total spoken narration fills 10 full minutes: Scene 1: 00:25-01:25, Scene 2: 01:25-02:25, Scene 3: 02:25-03:25, Scene 4: 03:25-04:25, Scene 5: 04:25-05:25, Scene 6: 05:25-06:25, Scene 7: 06:25-07:25, Scene 8: 07:25-08:25, Scene 9: 08:25-09:15, Scene 10: 09:15-10:00 climax + legacy + CTA). estimatedDuration MUST be "${resolvedMinutes}:00".`;

    const avoidTitlesText =
      Array.isArray(existingTitles) && existingTitles.length > 0
        ? `\n- تجنب تكرار أو محاكاة هذه العناوين الموجودة بالفعل في القناة:\n${existingTitles
            .slice(0, 10)
            .map((t) => `  * ${t}`)
            .join("\n")}`
        : "";

    const avoidCoversText =
      Array.isArray(existingCoverKeys) && existingCoverKeys.length > 0
        ? `\n- يجب اختيار \`coverImageKey\` غلافاً مختلفاً عن الأغلفة المستخدمة سابقاً: (${existingCoverKeys.join(", ")})`
        : "";

    const freshPriorityText =
      freshUnusedKeys.length > 0
        ? `\n- أولوية قصوى للتجديد وعدم التكرار: هذه المشاهد الحديثة لم تُستخدم في أي فيديو حالي، استعملها أولاً ما أمكن (${freshUnusedKeys.join(", ")}).`
        : "";

    const prompt = `
أنت كاتب سيناريو ومخرج استراتيجي لقناة تاريخية عربية اسمها "حكايات زيدان" (${isTikTok ? "حساب تيك توك @hekayatzidan المرتبط بقناة يوتيوب @Zidan-mk9um" : "@Zidan-mk9um"}) يقدمها محمد زيدان.
اكتب برنامجاً تاريخياً متكاملاً باللغة العربية الفصحى السردية المشوقة حول الموضوع التالي:
الموضوع: "${topic}"
الحقبة: "${era}"
الأسلوب: "${tone}"
النوع: ${
      isTikTok
        ? "فيديو تيك توك عمودي طويل 9:16 (مدة إلزامية 65-75 ثانية — أكثر من دقيقة كاملة بدون #shorts وبدون جملة الفيديو المرتبط)"
        : isShorts
          ? "يوتيوب شورتس (YouTube Shorts 9:16)"
          : `فيديو برنامج يوتيوب طويل مدته ${resolvedMinutes} دقائق (Long-Form 16:9)`
    }

المتطلبات الإلزامية:
- ${sceneCountInstruction}${avoidTitlesText}${avoidCoversText}${freshPriorityText}
- لا تكرر نفس نص الهوك داخل المشهد الأول، لأن الهوك سيُدمج صوتياً ونصياً قبل المشهد الأول مباشرة! اجعل المشهد الأول يكمل السرد مباشرة بعد الهوك بسلاسة تامة.
- العنوان الرئيسي مطابق لمعايير CTR العالية (بدون أي رموز أو ملاحظات برومبت مثل ←).
- الهوك التشويقي مكتوب حرفياً ليخطف الانتباه في أول 3 ثوانٍ للشورتس/تيك توك أو أول 20 ثانية للفيديو.
- الوصف، الهاشتاج${isTikTok ? " (مناسب لتيك توك بدون #shorts)" : ""}، Tags، Cards، End Screen، Related Video، و3 تعليقات جاهزة.
- قاعدة إلزامية للصور والمشاهد المتحركة:
  اختر \`coverImageKey\` و \`imageKey\` لكل مشهد بحيث تكون **كلها مختلفة تماماً بدون أي تكرار بين الغلاف وأي مشهد، أو بين أي مشهدين**، ومعبرة فعلياً عن الحدث في ذلك المشهد، من القائمة التالية فقط:
  ${JSON.stringify(catalog, null, 2)}
- لكل غلاف ولكل مشهد: حدد نوع الحركة البصرية \`motionType\` من (${validMotions.join(", ")}) ونوع المؤثرات الجوية المتحركة \`atmosphere\` من (${validAtmospheres.join(", ")}) بما يناسب الحدث.
- قاعدة القواعد الثابتة لقناة حكايات زيدان (ملف 01 و 07):
  * ممنوع تماماً تصوير أو تجسيد الأنبياء في الوصف البصري (visualCue)؛ وأي موضوع ديني يُتناول بحياد تاريخي تام.
  * ممنوع كتابة أسماء أشخاص حقيقيين معاصرين أو مشهورين في الوصف البصري للصور (visualCue).
  * يُفضّل كتابة الأرقام المهمة في السرد الصوتي بالحروف العربية (مثل: ثلاثمائة، ألف وأربعمائة) لسلامة نطق المعلق الصوتي (ElevenLabs / Google Vids).
  * تجنب تماماً تكرار المواضيع المنشورة سابقاً على القناة (قمبيز، إمحتب، توت عنخ آمون، أول إضراب عمال، رمسيس الثاني/الثالث، حتشبسوت، كليوباترا، نفرتيتي، نفرتاري، أبو الهول، بردية وادي الجرف، الشدة المستنصرية، قوم سبأ، الإسكندر، مينا، سقنن رع، المدينة الذهبية، الطرف الصناعي، المسلة الناقصة، لصوص المقابر، مذبحة القلعة، مرنبتاح، حجر رشيد، إخناتون، مكتبة الإسكندرية، بيبي الثاني، مركب خوفو، الهرم الأسود).
- لكل مشهد: اكتب نص السرد الصوتي الكامل (narration) بغزارة وتفاصيل تاريخية مشوقة لقراءة راوٍ رجل يحكي قصة (${isTikTok ? "35-45 كلمة للمشهد الواحد × 4 مشاهد لتتجاوز المدة الإجمالية دقيقة كاملة" : isShorts ? "40-50 كلمة للمشهد" : "115-135 كلمة للمشهد الواحد ليبلغ الفيديو الكامل 10 دقائق"}), ووصف بصري، وكلمة أو كلمتين معبرتين جداً (bottomLeftKeyword) **بدون كتابة كلمة "المشهد" أبداً**.
`;

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        systemInstruction:
          "You are an elite Arabic historical documentary scriptwriter producing full 10-minute 10-chapter YouTube programs. Always return valid JSON matching the schema, write deeply detailed ~125-word narration per scene for 10-minute videos, ensure coverImageKey and all 10 scene imageKey values are strictly distinct without duplicates and prefer keys not present in existingUsedImageKeys, and specify motionType and atmosphere for every scene.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: [
            "title",
            "ctrAlternatives",
            "hook",
            "description",
            "hashtags",
            "tags",
            "cards",
            "endScreen",
            "relatedVideo",
            "comments",
            "coverKeyword",
            "coverImageKey",
            "coverMotion",
            "coverAtmosphere",
            "estimatedDuration",
            "scenes",
          ],
          properties: {
            title: { type: Type.STRING },
            ctrAlternatives: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            hook: { type: Type.STRING },
            description: { type: Type.STRING },
            hashtags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            tags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            cards: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  timestamp: { type: Type.STRING },
                  label: { type: Type.STRING },
                  targetSuggestion: { type: Type.STRING },
                },
              },
            },
            endScreen: { type: Type.STRING },
            relatedVideo: { type: Type.STRING },
            comments: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  type: { type: Type.STRING },
                  text: { type: Type.STRING },
                },
              },
            },
            coverKeyword: { type: Type.STRING },
            coverImageKey: { type: Type.STRING },
            coverMotion: { type: Type.STRING },
            coverAtmosphere: { type: Type.STRING },
            estimatedDuration: { type: Type.STRING },
            scenes: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sceneNumber: { type: Type.INTEGER },
                  timestamp: { type: Type.STRING },
                  title: { type: Type.STRING },
                  narration: { type: Type.STRING },
                  visualCue: { type: Type.STRING },
                  bottomLeftKeyword: { type: Type.STRING },
                  imageKey: { type: Type.STRING },
                  motionType: { type: Type.STRING },
                  atmosphere: { type: Type.STRING },
                },
              },
            },
          },
        },
      },
    });

    const parsed = JSON.parse((response.text ?? "{}").trim());

    // Strictly enforce unique coverImageKey (avoid existingCoverKeys & prefer !globallyUsed) AND zero overlap across all scenes
    const usedCovers = new Set(
      Array.isArray(existingCoverKeys) ? existingCoverKeys : []
    );
    const used = new Set<string>();
    let resolvedCoverKey = parsed.coverImageKey;
    if (
      !resolvedCoverKey ||
      !availableKeys.includes(resolvedCoverKey) ||
      usedCovers.has(resolvedCoverKey)
    ) {
      resolvedCoverKey =
        availableKeys.find((k) => !usedCovers.has(k) && !globallyUsed.has(k)) ||
        availableKeys.find((k) => !usedCovers.has(k)) ||
        (resolvedCoverKey && availableKeys.includes(resolvedCoverKey)
          ? resolvedCoverKey
          : availableKeys[0]);
    }
    used.add(resolvedCoverKey);

    const stripSceneWord = (val: string | undefined, fallback: string) =>
      (val || "").replace(/المشهد\s*\d*/g, "").trim() || fallback;

    const scenesList = Array.isArray(parsed.scenes) ? parsed.scenes : [];
    const normalizedScenes = scenesList.map(
      (
        scene: {
          sceneNumber?: number;
          timestamp?: string;
          title?: string;
          narration?: string;
          visualCue?: string;
          imageKey?: string;
          motionType?: string;
          atmosphere?: string;
          bottomLeftKeyword?: string;
        },
        idx: number
      ) => {
        let key = scene.imageKey;
        if (!key || !availableKeys.includes(key) || used.has(key)) {
          key =
            availableKeys.find((k) => !used.has(k) && !globallyUsed.has(k)) ||
            availableKeys.find((k) => !used.has(k)) ||
            availableKeys[(idx + 1) % availableKeys.length];
        }
        used.add(key);

        const motionType =
          scene.motionType && validMotions.includes(scene.motionType)
            ? scene.motionType
            : validMotions[idx % validMotions.length];

        const atmosphere =
          scene.atmosphere && validAtmospheres.includes(scene.atmosphere)
            ? scene.atmosphere
            : "gold_motes";

        return {
          ...scene,
          sceneNumber: idx + 1,
          imageKey: key,
          motionType,
          atmosphere,
          bottomLeftKeyword: stripSceneWord(scene.bottomLeftKeyword, "حكاية تاريخية"),
        };
      }
    );

    const coverMotion =
      parsed.coverMotion && validMotions.includes(parsed.coverMotion)
        ? parsed.coverMotion
        : "zoom_in";
    const coverAtmosphere =
      parsed.coverAtmosphere && validAtmospheres.includes(parsed.coverAtmosphere)
        ? parsed.coverAtmosphere
        : "gold_motes";

    res.json({
      id: `ai-${Date.now()}`,
      formatType,
      era,
      title: parsed.title || topic,
      ctrAlternatives: Array.isArray(parsed.ctrAlternatives)
        ? parsed.ctrAlternatives
        : [],
      hook: parsed.hook || "",
      description: parsed.description || "",
      hashtags: Array.isArray(parsed.hashtags) ? parsed.hashtags : [],
      tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      cards: Array.isArray(parsed.cards) ? parsed.cards : [],
      endScreen: parsed.endScreen || "",
      relatedVideo: parsed.relatedVideo || "",
      comments: Array.isArray(parsed.comments) ? parsed.comments : [],
      coverKeyword: stripSceneWord(parsed.coverKeyword, "حكايات زيدان"),
      coverImageKey: resolvedCoverKey,
      coverMotion,
      coverAtmosphere,
      estimatedDuration: isTikTok ? "01:08" : isShorts ? "00:48" : `${resolvedMinutes}:00`,
      scenes: normalizedScenes,
    });
  } catch (err: unknown) {
    console.error("Script Gen Error:", err);
    const message =
      err instanceof Error ? err.message : "تعذر توليد السكريبت في الوقت الحالي.";
    res.status(500).json({ error: message });
  }
});

// 3b. Expand any existing video script into a full 10-minute / 10-distinct-scene documentary program
app.post("/api/expand-script", async (req, res) => {
  try {
    const { script, existingUsedImageKeys = [] } = req.body as {
      script?: {
        id: string;
        title: string;
        era: string;
        hook: string;
        coverImageKey: string;
        scenes: { sceneNumber: number; title: string; narration: string; imageKey: string }[];
      };
      existingUsedImageKeys?: string[];
    };

    if (!script || !script.title) {
      res.status(400).json({ error: "بيانات السكريبت مطلوبة للتوسيع إلى 10 دقائق." });
      return;
    }

    const catalog = VIDEO_3D_CATALOG;
    const availableKeys = Object.keys(catalog);
    const globallyUsed = new Set<string>(
      Array.isArray(existingUsedImageKeys) ? existingUsedImageKeys : []
    );
    const freshUnusedKeys = availableKeys.filter((k) => !globallyUsed.has(k));
    const validMotions = ["zoom_in", "zoom_out", "pan_right", "pan_left", "cinematic_drift"];
    const validAtmospheres = ["gold_motes", "embers", "sand_dust", "night_mist"];

    const freshPriorityText =
      freshUnusedKeys.length > 0
        ? `\n- يفضل بشدة استخدام المشاهد ثلاثية الأبعاد غير المستعملة بعد في القناة: (${freshUnusedKeys.join(", ")}).`
        : "";

    const prompt = `
قم بتطوير وتوسيع هذا السكريبت التاريخي لقناة "حكايات زيدان" إلى حلقة برنامج وثائقي كاملة مدتها 10 دقائق دقيقة (10 مشاهد متصلة من 00:25 إلى 10:00):
- العنوان: ${script.title}
- الحقبة: ${script.era}
- الهوك الحالي (حافظ على قوته أو حسّنه): ${script.hook}
- مفتاح الغلاف المخصّص (لا تكرره في المشاهد): ${script.coverImageKey}${freshPriorityText}
- المشاهد الحالية لإغنائها والتوسع عليها إلى 10 مشاهد:
${script.scenes.map((s) => `* ${s.title}: ${s.narration}`).join("\n")}

المطلوب:
- بالضبط **10 مشاهد** متتابعة (00:25-01:25 حتى 09:15-10:00)، في كل مشهد نص سرد عربي مشوق يتراوح بين 115 و135 كلمة (~1,250-1,350 كلمة إجمالاً) لقراءة راوٍ وثائقي رجل.
- لكل مشهد \`imageKey\` مختلف تماماً عن الغلاف وعن جميع المشاهد التسعة الأخرى من القائمة:
  ${JSON.stringify(catalog, null, 2)}
- بدون كتابة كلمة "المشهد" في \`bottomLeftKeyword\`.
`;

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.MEDIUM },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: ["hook", "scenes"],
          properties: {
            hook: { type: Type.STRING },
            scenes: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  sceneNumber: { type: Type.INTEGER },
                  timestamp: { type: Type.STRING },
                  title: { type: Type.STRING },
                  narration: { type: Type.STRING },
                  visualCue: { type: Type.STRING },
                  bottomLeftKeyword: { type: Type.STRING },
                  imageKey: { type: Type.STRING },
                  motionType: { type: Type.STRING },
                  atmosphere: { type: Type.STRING },
                },
              },
            },
          },
        },
      },
    });

    const parsed = JSON.parse((response.text ?? "{}").trim());
    const used = new Set<string>([script.coverImageKey]);
    const stripSceneWord = (val: string | undefined, fallback: string) =>
      (val || "").replace(/المشهد\s*\d*/g, "").trim() || fallback;

    const scenes = (Array.isArray(parsed.scenes) ? parsed.scenes : []).map(
      (
        scene: {
          timestamp?: string;
          title?: string;
          narration?: string;
          visualCue?: string;
          imageKey?: string;
          motionType?: string;
          atmosphere?: string;
          bottomLeftKeyword?: string;
        },
        idx: number
      ) => {
        let key = scene.imageKey;
        if (!key || !availableKeys.includes(key) || used.has(key)) {
          key =
            availableKeys.find((k) => !used.has(k) && !globallyUsed.has(k)) ||
            availableKeys.find((k) => !used.has(k)) ||
            availableKeys[(idx + 1) % availableKeys.length];
        }
        used.add(key);

        return {
          sceneNumber: idx + 1,
          timestamp: scene.timestamp || `${String(idx).padStart(2, "0")}:25 - ${String(idx + 1).padStart(2, "0")}:25`,
          title: scene.title || `الفصل ${idx + 1}`,
          narration: scene.narration || "",
          visualCue: scene.visualCue || "",
          bottomLeftKeyword: stripSceneWord(scene.bottomLeftKeyword, "حكايات زيدان"),
          imageKey: key,
          motionType:
            scene.motionType && validMotions.includes(scene.motionType)
              ? scene.motionType
              : validMotions[idx % validMotions.length],
          atmosphere:
            scene.atmosphere && validAtmospheres.includes(scene.atmosphere)
              ? scene.atmosphere
              : "gold_motes",
        };
      }
    );

    res.json({
      hook: parsed.hook || script.hook,
      estimatedDuration: "10:00",
      scenes,
    });
  } catch (err: unknown) {
    console.error("Expand Script Error:", err);
    res.status(500).json({
      error: err instanceof Error ? err.message : "تعذر توسيع السكريبت إلى 10 دقائق.",
    });
  }
});

// 4. Legacy custom numbers diagnose endpoint (kept for direct manual metric tweaks)
app.post("/api/diagnose", async (req, res) => {
  try {
    const {
      subscribers = 0,
      totalViews = 0,
      watchHours = 0,
      avgCtr = "3.5%",
      avgRetention = "38%",
      recentTitles = "",
    } = req.body as {
      subscribers?: number;
      totalViews?: number;
      watchHours?: number;
      avgCtr?: string;
      avgRetention?: string;
      recentTitles?: string;
    };

    const prompt = `
قم بعمل تشخيص استراتيجي دقيق لقناة يوتيوب عربية تاريخية اسمها "حكايات زيدان" (@Zidan-mk9um) لمحمد زيدان.
البيانات المدخلة:
- المشتركون الحاليون: ${subscribers}
- إجمالي المشاهدات: ${totalViews}
- ساعات المشاهدة العلنية: ${watchHours}
- متوسط نسبة النقر (CTR): ${avgCtr}
- متوسط نسبة الاحتفاظ (Retention): ${avgRetention}
- أحدث العناوين المنشورة: ${recentTitles || "قصص تاريخية مصرية وعربية"}

قدّم ملخصاً، 3 نقاط اختناق، 3 إجراءات فورية، والتوزيع المقترح للنشر.
`;

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          required: [
            "summary",
            "bottlenecks",
            "immediateActions",
            "recommendedMix",
          ],
          properties: {
            summary: { type: Type.STRING },
            bottlenecks: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            immediateActions: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
            recommendedMix: { type: Type.STRING },
          },
        },
      },
    });

    const parsed = JSON.parse((response.text ?? "{}").trim());
    res.json({
      summary: parsed.summary || "",
      bottlenecks: Array.isArray(parsed.bottlenecks) ? parsed.bottlenecks : [],
      immediateActions: Array.isArray(parsed.immediateActions)
        ? parsed.immediateActions
        : [],
      recommendedMix: parsed.recommendedMix || "",
    });
  } catch (err: unknown) {
    console.error("Diagnose Error:", err);
    const message =
      err instanceof Error ? err.message : "تعذر تحديث التشخيص بالذكاء الاصطناعي.";
    res.status(500).json({ error: message });
  }
});

// 4b. Public TikTok profile check (@hekayatzidan)
app.post("/api/tiktok-audit", async (req, res) => {
  try {
    const rawHandle = String((req.body as { handle?: string })?.handle || "@hekayatzidan").trim();
    const cleanHandle = rawHandle.startsWith("@") ? rawHandle : `@${rawHandle}`;
    const profileUrl = `https://www.tiktok.com/${cleanHandle}`;

    const tikRes = await fetch(profileUrl, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en;q=0.9",
      },
    });

    if (!tikRes.ok) {
      res.json({
        reachable: false,
        handle: cleanHandle,
        profileUrl,
        note: `صفحة تيك توك أعادت الحالة (${tikRes.status})؛ يمكنك إدخال أرقامك يدوياً أو متابعة الحساب مباشرة من الرابط.`,
      });
      return;
    }

    const html = await tikRes.text();
    let nickname = "HekayatZidan";
    let bio = "";
    let followers: number | null = null;
    let following: number | null = null;
    let likes: number | null = null;
    let videoCount: number | null = null;
    let youtubeLinked = false;
    let youtubeChannelTitle = "";
    let bioLink = "";
    let isPersonalAccount = true;
    let isPublic = true;

    const jsonMatch = html.match(
      /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
    );
    if (jsonMatch?.[1]) {
      try {
        const parsed = JSON.parse(jsonMatch[1]) as {
          __DEFAULT_SCOPE__?: {
            "webapp.user-detail"?: {
              userInfo?: {
                user?: {
                  nickname?: string;
                  signature?: string;
                  privateAccount?: boolean;
                  youtube_channel_id?: string;
                  youtube_channel_title?: string;
                  bioLink?: { link?: string };
                  commerceUserInfo?: { commerceUser?: boolean };
                };
                stats?: {
                  followerCount?: number;
                  followingCount?: number;
                  heartCount?: number;
                  videoCount?: number;
                };
              };
            };
          };
        };
        const userDetail = parsed.__DEFAULT_SCOPE__?.["webapp.user-detail"]?.userInfo;
        if (userDetail?.user) {
          nickname = userDetail.user.nickname || nickname;
          bio = userDetail.user.signature || bio;
          youtubeLinked = Boolean(userDetail.user.youtube_channel_id);
          youtubeChannelTitle = userDetail.user.youtube_channel_title || "";
          bioLink = userDetail.user.bioLink?.link || "";
          isPersonalAccount = !userDetail.user.commerceUserInfo?.commerceUser;
          isPublic = !userDetail.user.privateAccount;
        }
        if (userDetail?.stats) {
          followers =
            typeof userDetail.stats.followerCount === "number"
              ? userDetail.stats.followerCount
              : null;
          following =
            typeof userDetail.stats.followingCount === "number"
              ? userDetail.stats.followingCount
              : null;
          likes =
            typeof userDetail.stats.heartCount === "number"
              ? userDetail.stats.heartCount
              : null;
          videoCount =
            typeof userDetail.stats.videoCount === "number"
              ? userDetail.stats.videoCount
              : null;
        }
      } catch {
        // Fallback below
      }
    }

    res.json({
      reachable: followers !== null || bio.length > 0,
      handle: cleanHandle,
      profileUrl,
      nickname,
      bio,
      followers,
      following,
      likes,
      videoCount,
      youtubeLinked,
      youtubeChannelTitle,
      bioLink,
      isPersonalAccount,
      isPublic,
      fetchedAt: new Date().toISOString(),
      note:
        followers !== null
          ? "تم جلب بيانات حساب تيك توك مباشرة بنجاح."
          : "تيك توك أخفى الأرقام عن الجلب التلقائي في المتصفح (حماية Anti-Bot)؛ يمكنك فتح الحساب مباشرة أو تسجيل أرقامك يدوياً أدناه.",
    });
  } catch (err: unknown) {
    res.json({
      reachable: false,
      handle: "@hekayatzidan",
      profileUrl: "https://www.tiktok.com/@hekayatzidan",
      note:
        err instanceof Error
          ? err.message
          : "تعذر الاتصال المباشر بخوادم تيك توك.",
    });
  }
});

// 4c. Review a specific uploaded TikTok video by URL
app.post("/api/tiktok-video-audit", async (req, res) => {
  try {
    const rawUrl = String((req.body as { videoUrl?: string })?.videoUrl || "").trim();
    if (!rawUrl || !rawUrl.includes("tiktok.com")) {
      res.status(400).json({ error: "يرجى إدخال رابط فيديو تيك توك صحيح (يحتوي على tiktok.com)." });
      return;
    }

    const vidRes = await fetch(rawUrl, {
      redirect: "follow",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en;q=0.9",
      },
    });

    if (!vidRes.ok) {
      res.status(502).json({
        error: `تعذر فتح رابط الفيديو (${vidRes.status}). تأكد أن الفيديو منشور كـ Everyone (عام).`,
      });
      return;
    }

    const resolvedUrl = vidRes.url || rawUrl;
    const html = await vidRes.text();

    let desc = "";
    let durationSec: number | null = null;
    let views: number | null = null;
    let likes: number | null = null;
    let comments: number | null = null;
    let shares: number | null = null;
    let saves: number | null = null;
    let authorHandle = "";
    let createdAt = "";

    const jsonMatch = html.match(
      /<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/
    );
    if (jsonMatch?.[1]) {
      try {
        const parsed = JSON.parse(jsonMatch[1]) as {
          __DEFAULT_SCOPE__?: {
            "webapp.video-detail"?: {
              itemInfo?: {
                itemStruct?: {
                  desc?: string;
                  createTime?: number | string;
                  author?: { uniqueId?: string };
                  video?: { duration?: number };
                  stats?: {
                    playCount?: number;
                    diggCount?: number;
                    commentCount?: number;
                    shareCount?: number;
                    collectCount?: number;
                  };
                };
              };
            };
          };
        };
        const item = parsed.__DEFAULT_SCOPE__?.["webapp.video-detail"]?.itemInfo?.itemStruct;
        if (item) {
          desc = item.desc || "";
          authorHandle = item.author?.uniqueId ? `@${item.author.uniqueId}` : "";
          durationSec = typeof item.video?.duration === "number" ? item.video.duration : null;
          views = typeof item.stats?.playCount === "number" ? item.stats.playCount : null;
          likes = typeof item.stats?.diggCount === "number" ? item.stats.diggCount : null;
          comments = typeof item.stats?.commentCount === "number" ? item.stats.commentCount : null;
          shares = typeof item.stats?.shareCount === "number" ? item.stats.shareCount : null;
          saves = typeof item.stats?.collectCount === "number" ? item.stats.collectCount : null;
          if (item.createTime) {
            createdAt = new Date(Number(item.createTime) * 1000).toISOString();
          }
        }
      } catch {
        // Fallback to oEmbed below
      }
    }

    if (!desc) {
      try {
        const oembedRes = await fetch(
          `https://www.tiktok.com/oembed?url=${encodeURIComponent(resolvedUrl)}`
        );
        if (oembedRes.ok) {
          const oembed = (await oembedRes.json()) as {
            title?: string;
            author_name?: string;
          };
          desc = oembed.title || "";
          authorHandle = authorHandle || oembed.author_name || "";
        }
      } catch {
        // ignore oEmbed fallback error
      }
    }

    const lowerDesc = desc.toLowerCase();
    const hasYoutubeShortsTag =
      lowerDesc.includes("#shorts") || lowerDesc.includes("#youtubeshorts");
    const mentionsYoutubeChannel =
      desc.includes("Zidan-mk9um") ||
      desc.includes("حكايات زيدان") ||
      lowerDesc.includes("youtube") ||
      desc.includes("يوتيوب");
    const hashtagMatches = desc.match(/#[\p{L}\p{N}_]+/gu) || [];

    const checks = [
      {
        label: "خلو الكابشن من #shorts الخاص بيوتيوب",
        ok: desc.length > 0 ? !hasYoutubeShortsTag : null,
        detail:
          desc.length === 0
            ? "لم يتوفر نص الكابشن تلقائياً"
            : hasYoutubeShortsTag
              ? "يوجد #shorts في الوصف — احذفه في الفيديو القادم لأنه خاص بيوتيوب"
              : "ممتاز — الوصف نظيف وخالٍ من #shorts",
      },
      {
        label: "توجيه المشاهد لقناة يوتيوب (@Zidan-mk9um)",
        ok: desc.length > 0 ? mentionsYoutubeChannel : null,
        detail:
          desc.length === 0
            ? "تأكد أن الوصف وأول تعليق يذكران حكايات زيدان (@Zidan-mk9um)"
            : mentionsYoutubeChannel
              ? "ممتاز — يوجد ذكر لقناة يوتيوب حكايات زيدان في الوصف"
              : "أضف في أول تعليق مثبّت: القصة الكاملة 10 دقائق على يوتيوب حكايات زيدان (@Zidan-mk9um)",
      },
      {
        label: "مدة الفيديو (> 60 ثانية للمكافآت والانتشار)",
        ok: durationSec !== null ? durationSec >= 60 && durationSec <= 180 : null,
        detail:
          durationSec !== null
            ? durationSec >= 60
              ? `المدة الفعلية: ${durationSec} ثانية (تتجاوز الدقيقة الكاملة ومناسبة لخوارزمية تيك توك ✔)`
              : `المدة الفعلية: ${durationSec} ثانية (أقل من دقيقة — يُفضّل جعل المقاطع القادمة 63+ ثانية في الاستوديو)`
            : "المدة غير متاحة تلقائياً من الرابط",
      },
      {
        label: "عدد الهاشتاجات (3 إلى 7 هاشتاجات)",
        ok: desc.length > 0 ? hashtagMatches.length >= 3 && hashtagMatches.length <= 8 : null,
        detail:
          desc.length > 0
            ? `${hashtagMatches.length} هاشتاجات: ${hashtagMatches.slice(0, 7).join(" ")}`
            : "استخدم 4–6 هاشتاجات تاريخية عربية",
      },
    ];

    res.json({
      reachable: Boolean(desc || views !== null),
      videoUrl: resolvedUrl,
      authorHandle,
      desc,
      durationSec,
      views,
      likes,
      comments,
      shares,
      saves,
      createdAt,
      hashtags: hashtagMatches,
      checks,
    });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "تعذر فحص رابط فيديو تيك توك.",
    });
  }
});

let cachedInnertubeKey: { key: string; expiresAt: number } | null = null;

function extractYouTubeVideoId(rawInput: string): {
  videoId: string | null;
  urlHintIsShort: boolean;
} {
  const trimmed = rawInput.trim();
  const urlHintIsShort = trimmed.includes("/shorts/");

  if (/^[a-zA-Z0-9_-]{11}$/.test(trimmed)) {
    return { videoId: trimmed, urlHintIsShort: false };
  }

  try {
    const parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
    if (host === "youtu.be") {
      const seg = parsed.pathname.split("/").filter(Boolean)[0];
      if (seg && /^[a-zA-Z0-9_-]{11}$/.test(seg)) {
        return { videoId: seg, urlHintIsShort: false };
      }
    }
    if (host.includes("youtube.com")) {
      const vParam = parsed.searchParams.get("v");
      if (vParam && /^[a-zA-Z0-9_-]{11}$/.test(vParam)) {
        return { videoId: vParam, urlHintIsShort };
      }
      const parts = parsed.pathname.split("/").filter(Boolean);
      const shortsIdx = parts.indexOf("shorts");
      if (shortsIdx !== -1 && parts[shortsIdx + 1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[shortsIdx + 1])) {
        return { videoId: parts[shortsIdx + 1], urlHintIsShort: true };
      }
      const videoIdx = parts.indexOf("video");
      if (videoIdx !== -1 && parts[videoIdx + 1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[videoIdx + 1])) {
        return { videoId: parts[videoIdx + 1], urlHintIsShort: false };
      }
      const embedIdx = parts.indexOf("embed");
      if (embedIdx !== -1 && parts[embedIdx + 1] && /^[a-zA-Z0-9_-]{11}$/.test(parts[embedIdx + 1])) {
        return { videoId: parts[embedIdx + 1], urlHintIsShort: false };
      }
    }
  } catch {
    const fallbackMatch = trimmed.match(/(?:v=|\/shorts\/|youtu\.be\/|\/video\/)([a-zA-Z0-9_-]{11})/);
    if (fallbackMatch?.[1]) {
      return { videoId: fallbackMatch[1], urlHintIsShort };
    }
  }

  return { videoId: null, urlHintIsShort };
}

async function getYouTubeInnertubeKey(videoId: string): Promise<string | null> {
  if (cachedInnertubeKey && Date.now() < cachedInnertubeKey.expiresAt) {
    return cachedInnertubeKey.key;
  }
  try {
    const watchRes = await fetch(`https://www.youtube.com/watch?v=${videoId}`, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        "Accept-Language": "ar,en;q=0.9",
      },
    });
    if (!watchRes.ok) return null;
    const html = await watchRes.text();
    const key = html.match(/"INNERTUBE_API_KEY":"([^"]+)"/)?.[1] || null;
    if (key) {
      cachedInnertubeKey = { key, expiresAt: Date.now() + 60 * 60 * 1000 };
    }
    return key;
  } catch {
    return null;
  }
}

function normalizeTitleKey(title: string): string {
  return title
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

// 4d. Review a specific uploaded YouTube video or Short by URL
app.post("/api/youtube-video-audit", async (req, res) => {
  try {
    const rawUrl = String((req.body as { videoUrl?: string })?.videoUrl || "").trim();
    const { videoId, urlHintIsShort } = extractYouTubeVideoId(rawUrl);

    if (!videoId) {
      res.status(400).json({
        error:
          "يرجى إدخال رابط فيديو أو شورتس يوتيوب صحيح (مثال: youtube.com/watch?v=... أو youtube.com/shorts/... أو youtu.be/...).",
      });
      return;
    }

    const watchUrl = `https://www.youtube.com/watch?v=${videoId}`;

    const [oembedRes, rssRes, innertubeKey] = await Promise.all([
      fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(
          urlHintIsShort ? `https://www.youtube.com/shorts/${videoId}` : watchUrl
        )}&format=json`
      ).catch(() => null),
      fetch("https://www.youtube.com/feeds/videos.xml?channel_id=UCZhLNt9Hh8MdouCyEAj4KAA", {
        headers: { "User-Agent": "Mozilla/5.0" },
      }).catch(() => null),
      getYouTubeInnertubeKey(videoId),
    ]);

    let title = "";
    let authorName = "";
    let authorUrl = "";
    let thumbnailUrl = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
    let oembedIsPortrait = false;

    if (oembedRes && oembedRes.ok) {
      try {
        const oe = (await oembedRes.json()) as {
          title?: string;
          author_name?: string;
          author_url?: string;
          thumbnail_url?: string;
          width?: number;
          height?: number;
        };
        title = oe.title || "";
        authorName = oe.author_name || "";
        authorUrl = oe.author_url || "";
        if (oe.thumbnail_url) thumbnailUrl = oe.thumbnail_url;
        if (oe.width && oe.height && oe.height > oe.width) {
          oembedIsPortrait = true;
        }
      } catch {
        // ignore oEmbed parse errors
      }
    }

    let description = "";
    let views: number | null = null;
    let likes: number | null = null;
    let comments: number | null = null;
    let dateText = "";
    let publishedIso = "";
    let rssLinkHref = "";
    let isShort = urlHintIsShort || oembedIsPortrait;

    const rssVideos: {
      videoId: string;
      title: string;
      published: string;
      views: number;
      description: string;
      href: string;
      likes: number | null;
    }[] = [];

    if (rssRes && rssRes.ok) {
      const rss = await rssRes.text();
      const entryMatches = rss.matchAll(/<entry>([\s\S]*?)<\/entry>/g);
      for (const m of entryMatches) {
        const block = m[1];
        const vid = block.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1] || "";
        const vTitle = decodeXmlEntities(block.match(/<title>([^<]+)<\/title>/)?.[1] || "");
        const vPub = block.match(/<published>([^<]+)<\/published>/)?.[1] || "";
        const vViews = Number(block.match(/<media:statistics views="(\d+)"/)?.[1] || "0");
        const vLikesStr = block.match(/<media:starRating count="(\d+)"/)?.[1];
        const vDesc = decodeXmlEntities(
          block.match(/<media:description>([\s\S]*?)<\/media:description>/)?.[1] || ""
        );
        const vHref =
          block.match(/<link rel="alternate" href="([^"]+)"/)?.[1] ||
          `https://www.youtube.com/watch?v=${vid}`;
        if (vid) {
          rssVideos.push({
            videoId: vid,
            title: vTitle,
            published: vPub,
            views: vViews,
            description: vDesc,
            href: vHref,
            likes: vLikesStr ? Number(vLikesStr) : null,
          });
        }
      }

      const matchedRss = rssVideos.find((v) => v.videoId === videoId);
      if (matchedRss) {
        title = title || matchedRss.title;
        description = matchedRss.description || description;
        views = matchedRss.views;
        if (matchedRss.likes !== null) likes = matchedRss.likes;
        publishedIso = matchedRss.published;
        rssLinkHref = matchedRss.href;
        if (matchedRss.href.includes("/shorts/")) {
          isShort = true;
        }
      }
    }

    if (innertubeKey) {
      try {
        const nextRes = await fetch(
          `https://www.youtube.com/youtubei/v1/next?key=${innertubeKey}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              context: {
                client: {
                  clientName: "WEB",
                  clientVersion: "2.20241114.01.00",
                  hl: "en",
                  gl: "US",
                },
              },
              videoId,
            }),
          }
        );
        if (nextRes.ok) {
          const nextJson = (await nextRes.json()) as Record<string, unknown>;
          const contents =
            ((
              (
                (nextJson?.contents as Record<string, unknown>)
                  ?.twoColumnWatchNextResults as Record<string, unknown>
              )?.results as Record<string, unknown>
            )?.results as { contents?: Array<Record<string, unknown>> })?.contents || [];

          const primary = contents.find((c) => c.videoPrimaryInfoRenderer)
            ?.videoPrimaryInfoRenderer as Record<string, unknown> | undefined;
          const secondary = contents.find((c) => c.videoSecondaryInfoRenderer)
            ?.videoSecondaryInfoRenderer as Record<string, unknown> | undefined;

          const primaryRuns = (
            primary?.title as { runs?: Array<{ text?: string }> } | undefined
          )?.runs;
          if (primaryRuns && primaryRuns.length > 0) {
            title = primaryRuns.map((r) => r.text || "").join("") || title;
          }

          const viewStr = (
            (
              primary?.viewCount as {
                videoViewCountRenderer?: { viewCount?: { simpleText?: string } };
              } | undefined
            )?.videoViewCountRenderer?.viewCount?.simpleText || ""
          ).replace(/[^\d]/g, "");
          if (viewStr) {
            views = Number(viewStr);
          }

          const dText = (primary?.dateText as { simpleText?: string } | undefined)?.simpleText;
          if (dText) dateText = dText;

          const ownerRuns = (
            (
              secondary?.owner as {
                videoOwnerRenderer?: { title?: { runs?: Array<{ text?: string }> } };
              } | undefined
            )?.videoOwnerRenderer?.title?.runs
          );
          if (ownerRuns?.[0]?.text) {
            authorName = ownerRuns[0].text;
          }

          const serialized = JSON.stringify(nextJson);
          const descMatch = serialized.match(
            /"attributedDescriptionBodyText":\{"content":"((?:[^"\\]|\\.)*)"/
          );
          if (descMatch?.[1]) {
            try {
              const parsedDesc = JSON.parse(`"${descMatch[1]}"`) as string;
              if (parsedDesc.length >= description.length) {
                description = parsedDesc;
              }
            } catch {
              // ignore unescape error
            }
          }

          const likeStr = (
            (
              (
                (
                  (
                    (
                      (
                        (
                          primary?.videoActions as {
                            menuRenderer?: {
                              topLevelButtons?: Array<{
                                segmentedLikeDislikeButtonViewModel?: {
                                  likeButtonViewModel?: {
                                    likeButtonViewModel?: {
                                      toggleButtonViewModel?: {
                                        toggleButtonViewModel?: {
                                          defaultButtonViewModel?: {
                                            buttonViewModel?: { title?: string };
                                          };
                                        };
                                      };
                                    };
                                  };
                                };
                              }>;
                            };
                          } | undefined
                        )?.menuRenderer?.topLevelButtons?.[0]
                      )?.segmentedLikeDislikeButtonViewModel?.likeButtonViewModel
                        ?.likeButtonViewModel?.toggleButtonViewModel?.toggleButtonViewModel
                        ?.defaultButtonViewModel?.buttonViewModel?.title
                    ) || ""
                  )
                )
              )
            )
          ).trim();
          if (/^\d+$/.test(likeStr)) {
            likes = Number(likeStr);
          }

          const commentEntry = contents.find(
            (c) =>
              (
                c.itemSectionRenderer as {
                  contents?: Array<{ commentsEntryPointHeaderRenderer?: unknown }>;
                } | undefined
              )?.contents?.[0]?.commentsEntryPointHeaderRenderer
          );
          const commentSimple = (
            (
              commentEntry?.itemSectionRenderer as {
                contents?: Array<{
                  commentsEntryPointHeaderRenderer?: {
                    commentCount?: { simpleText?: string };
                  };
                }>;
              } | undefined
            )?.contents?.[0]?.commentsEntryPointHeaderRenderer?.commentCount?.simpleText || ""
          ).replace(/[^\d]/g, "");
          if (commentSimple) {
            comments = Number(commentSimple);
          }
        }
      } catch {
        // Fallback smoothly to RSS/oEmbed data
      }
    }

    const lowerDesc = description.toLowerCase();
    const lowerTitle = title.toLowerCase();
    if (
      lowerTitle.includes("#shorts") ||
      lowerDesc.includes("#shorts") ||
      lowerDesc.includes("#youtubeshorts") ||
      /قصة تاريخية خاطفة|45 ثانية|46 ثانية|شورتس/i.test(description)
    ) {
      isShort = true;
    }

    const canonicalUrl = isShort
      ? `https://www.youtube.com/shorts/${videoId}`
      : rssLinkHref || `https://www.youtube.com/watch?v=${videoId}`;

    const hashtagMatches = `${title}\n${description}`.match(/#[\p{L}\p{N}_]+/gu) || [];
    const uniqueHashtags = Array.from(new Set(hashtagMatches));

    // Check 1: Title cleanliness & duplicate detection against channel's recent videos
    const hasAiNoteArtifact = /←|الأقوى|النسخة النهائية|ملاحظة:|\[.*\]/.test(title);
    const normTitle = normalizeTitleKey(title);
    const duplicateEntry = normTitle
      ? rssVideos.find(
          (v) => v.videoId !== videoId && normalizeTitleKey(v.title) === normTitle
        )
      : undefined;
    const titleLengthOk = title.length >= 18 && title.length <= 75;

    // Check 2: Format tags (#shorts for Shorts vs clean for Long Video)
    const hasShortsTag =
      lowerTitle.includes("#shorts") ||
      lowerDesc.includes("#shorts") ||
      lowerDesc.includes("#youtubeshorts");

    // Check 3: Funnel / CTA between Shorts <-> Long Video <-> TikTok
    const mentionsRelatedVideo =
      /الفيديو المرتبط|أسفل الشاشة|القصة الكاملة|الحلقة الكاملة|10 دقائق/.test(
        description
      );
    const mentionsChannelOrTikTok =
      description.includes("Zidan-mk9um") ||
      description.includes("حكايات زيدان") ||
      description.includes("hekayatzidan") ||
      lowerDesc.includes("tiktok") ||
      description.includes("اشترك");
    const hasChapters = /\b0?:?00:00\b|\b0:00\b/.test(description);

    // Check 4: Description richness
    const minDescLen = isShort ? 90 : 180;
    const descRichOk = description.trim().length >= minDescLen;

    // Check 5: Upload spacing vs neighboring videos in channel RSS
    let spacingOk: boolean | null = null;
    let spacingDetail =
      "الفيديو أقدم من آخر 15 إصداراً في التغذية الحية — تم فحص بياناته المباشرة بنجاح.";
    if (publishedIso && rssVideos.length > 1) {
      const targetTime = new Date(publishedIso).getTime();
      let minDiffMin = Infinity;
      let nearestTitle = "";
      for (const rv of rssVideos) {
        if (rv.videoId === videoId || !rv.published) continue;
        const diffMin = Math.abs(targetTime - new Date(rv.published).getTime()) / 60000;
        if (diffMin < minDiffMin) {
          minDiffMin = diffMin;
          nearestTitle = rv.title;
        }
      }
      if (Number.isFinite(minDiffMin)) {
        const hours = (minDiffMin / 60).toFixed(1);
        if (minDiffMin < 240) {
          spacingOk = false;
          spacingDetail = `تداخل زمني: نُشر بفارق ${
            minDiffMin < 60 ? `${Math.round(minDiffMin)} دقيقة` : `${hours} ساعة`
          } فقط عن «${nearestTitle.slice(0, 42)}...» — التباعد المثالي 6+ ساعات.`;
        } else {
          spacingOk = true;
          spacingDetail = `تباعد زمني ممتاز: أقرب فيديو مجاور كان بفارق ${hours} ساعة.`;
        }
      }
    }

    // Check 6: Engagement rate
    const engagementRate =
      views && views > 0 && likes !== null ? ((likes / views) * 100).toFixed(1) : null;

    const checks = [
      {
        label: "نظافة العنوان وعدم تكراره في القناة",
        ok:
          title.length === 0
            ? null
            : !hasAiNoteArtifact && !duplicateEntry && titleLengthOk,
        detail: duplicateEntry
          ? `عنوان مكرر حرفياً مع إصدار آخر في القناة! غيّر أحد العنوانين فوراً من YouTube Studio.`
          : hasAiNoteArtifact
            ? `يحتوي العنوان على رموز أو ملاحظات زائدة (← أو الأقوى) — احذفها فوراً من Studio.`
            : !titleLengthOk
              ? `طول العنوان (${title.length} حرف) — الأفضل بين 25 و75 حرفاً حتى لا يُقتطع.`
              : `ممتاز (${title.length} حرف): عنوان نظيف ومميز بدون تكرار أو زوائد.`,
      },
      {
        label: isShort
          ? "وسوم الشورتس (#shorts) والهاشتاجات"
          : "خلو الفيديو الطويل من #shorts + هاشتاجات البحث",
        ok: isShort
          ? hasShortsTag && uniqueHashtags.length >= 3
          : !hasShortsTag && uniqueHashtags.length >= 3,
        detail: isShort
          ? hasShortsTag
            ? `${uniqueHashtags.length} هاشتاجات مضبوطة مع #shorts (${uniqueHashtags
                .slice(0, 5)
                .join(" ")})`
            : "لا يوجد #shorts في العنوان أو الوصف — أضف #shorts مع 3–5 هاشتاجات تاريخية."
          : hasShortsTag
            ? "تحذير: يوجد وسم #shorts داخل وصف/عنوان فيديو طويل 16:9! احذفه فوراً."
            : uniqueHashtags.length >= 3
              ? `ممتاز: فيديو طويل نظيف مع ${uniqueHashtags.length} هاشتاجات بحث تاريخية.`
              : `عدد الهاشتاجات قليل (${uniqueHashtags.length}) — أضف 3 إلى 5 هاشتاجات تاريخية في نهاية الوصف.`,
      },
      {
        label: isShort
          ? "ربط الشورتس بالحلقة الطويلة (Related Video)"
          : "تهيئة الوصف: الفصول (00:00) + رابط تيك توك والاشتراك",
        ok: isShort
          ? mentionsRelatedVideo
          : mentionsChannelOrTikTok && hasChapters,
        detail: isShort
          ? mentionsRelatedVideo
            ? "ممتاز — الوصف يوجّه المشاهد للحلقات الكاملة / الفيديو المرتبط أسفل الشاشة."
            : "أضف في الوصف وأول تعليق: «شاهد القصة كاملة (10 دقائق) عبر الفيديو المرتبط أسفل الشاشة 👇» واربطه في Studio."
          : mentionsChannelOrTikTok && hasChapters
            ? "ممتاز — الوصف يحتوي على فصول زمنية + توجيه واضح للقناة/تيك توك."
            : `${!hasChapters ? "أضف فصول الحلقة الزمنية (00:00 المقدمة...) لرفع ظهور الفيديو في جوجل. " : ""}${
                !mentionsChannelOrTikTok
                  ? "أضف رابط تيك توك @hekayatzidan ودعوة الاشتراك لـ @Zidan-mk9um."
                  : ""
              }`.trim(),
      },
      {
        label: "عمق الوصف وكلمات البحث التاريخية (SEO)",
        ok: description.length > 0 ? descRichOk : null,
        detail:
          description.length === 0
            ? "الوصف فارغ حالياً — أضف 2–3 أسطر تشويقية غنية بالكلمات المفتاحية التاريخية."
            : descRichOk
              ? `وصف قوي (${description.trim().length} حرف) يخدم بحث يوتيوب.`
              : `الوصف قصير (${description.trim().length} حرف فقط) — وسّعه إلى ${minDescLen}+ حرف لإعطاء الخوارزمية سياقاً أفضل.`,
      },
      {
        label: "التباعد الزمني عن بقية إصدارات القناة",
        ok: spacingOk,
        detail: spacingDetail,
      },
      {
        label: "مؤشر المشاهدات والتفاعل الأولي",
        ok:
          views === null
            ? null
            : isShort
              ? views >= 200
              : views >= 50,
        detail:
          views !== null
            ? `${views.toLocaleString("en-US")} مشاهدة${
                likes !== null ? ` · ${likes.toLocaleString("en-US")} إعجاب` : ""
              }${engagementRate ? ` (نسبة تفاعل ${engagementRate}%)` : ""} — ثبّت سؤالاً جدلياً في أول تعليق.`
            : "أرقام المشاهدات غير متاحة حالياً لهذا الرابط.",
      },
    ];

    const recommendations: string[] = [];
    if (duplicateEntry) {
      recommendations.push("غيّر العنوان المكرر الآن من YouTube Studio لكي لا تنافس نفسك في البحث.");
    }
    if (isShort && !mentionsRelatedVideo) {
      recommendations.push("اربط هذا الشورتس بفيديو طويل عبر خانة Related Video في YouTube Studio.");
    }
    if (!isShort && (views ?? 0) < 50) {
      recommendations.push("انشر شورتس تشويقي مدته 40 ثانية مقتطع من هذه القصة واربطه بهذا الفيديو عبر Related Video مع غلاف 3D عالي التباين.");
    }
    if (!isShort && !hasChapters) {
      recommendations.push("أضف فصولاً زمنية تبدأ بـ 00:00 في الوصف لزيادة مدة الجلسة وظهور الفيديو في نتائج جوجل.");
    }
    if (recommendations.length === 0) {
      recommendations.push("الإعدادات الأساسية لهذا الإصدار قوية — ركّز الآن على تثبيت أول تعليق تفاعلي والرد على التعليقات في أول 24 ساعة.");
    }

    res.json({
      reachable: Boolean(title || views !== null),
      videoId,
      videoUrl: rawUrl,
      canonicalUrl,
      thumbnailUrl,
      isShort,
      title,
      authorName,
      authorUrl,
      publishedAt: publishedIso,
      dateText,
      views,
      likes,
      comments,
      description,
      hashtags: uniqueHashtags,
      checks,
      recommendations,
    });
  } catch (err: unknown) {
    res.status(500).json({
      error: err instanceof Error ? err.message : "تعذر فحص رابط فيديو يوتيوب.",
    });
  }
});

// Bilingual Arabic -> English Subtitle Translator (for gen_ass.py .ass export & in-app bilingual video burn-in)
app.post("/api/translate-subtitles", async (req, res) => {
  try {
    const { lines } = (req.body || {}) as { lines?: string[] };
    if (!Array.isArray(lines) || lines.length === 0) {
      res.status(400).json({ error: "يرجى إرسال الجمل العربية المطلوب ترجمتها." });
      return;
    }

    const cleanLines = lines
      .slice(0, 80)
      .map((l) => (typeof l === "string" ? l.trim() : ""));

    const prompt = `Translate each Arabic historical documentary subtitle line into concise, natural, cinematic English suitable for on-screen YouTube / Shorts subtitles.
Return a JSON array of strings with the EXACT SAME LENGTH (${cleanLines.length}) and exact index alignment as the input array. Keep each English subtitle crisp (ideally under 14 words per line if input is short, preserving meaning accurately).

Input Arabic lines:
${JSON.stringify(cleanLines, null, 2)}`;

    const response = await ai.models.generateContent({
      model: "gemini-4-hydrogen",
      contents: prompt,
      config: {
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.ARRAY,
          items: { type: Type.STRING },
        },
      },
    });

    const parsed = JSON.parse((response.text ?? "[]").trim());
    const translations: string[] = Array.isArray(parsed)
      ? cleanLines.map((_, idx) =>
          typeof parsed[idx] === "string" ? parsed[idx].trim() : ""
        )
      : cleanLines.map(() => "");

    res.json({ translations });
  } catch (err: unknown) {
    console.error("Translate Subtitles Error:", err);
    res.status(500).json({
      error:
        err instanceof Error
          ? err.message
          : "تعذر ترجمة الترجمة الإنجليزية حالياً.",
    });
  }
});

async function startServer() {
  const port = Number(process.env.PORT) || 3000;

  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(port, "0.0.0.0", () => {
    console.log(`Zidan History Studio server running on http://0.0.0.0:${port}`);
  });
}

startServer();
