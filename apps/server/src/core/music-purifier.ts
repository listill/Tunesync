import OpenAI from 'openai';
import { eq, inArray } from 'drizzle-orm';
import {
  isVideoPlatform,
  MusicContentCategorySchema,
  MusicContentVerdictSchema,
  type AiSettings,
  type CanonicalTrack,
  type MusicContentCategory,
  type MusicContentClassificationDto,
  type MusicContentSource,
  type MusicContentVerdict,
  type MusicPurifyExtractRequestInput,
  type MusicPurifyExtractResultDto,
  type MusicPurifyItemDto,
  type MusicPurifyOverrideRequestInput,
  type MusicPurifyOverrideResultDto,
  type MusicPurifyScanRequestInput,
  type MusicPurifyScanResponseDto,
  type Platform,
} from '@tunesync/shared';
import { mediaMusicClassifications, videoPlaylistCache, type DbContext } from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { chunkArray } from '../adapters/base.js';
import type { SyncService } from './sync-engine.js';
import type { PlaylistTransferService } from './playlist-transfer.js';
import { cleanVideoTrackForMusicSync, isOfficialMusicChannel } from './video-matcher.js';
import { inspectYouTubeVideoMusicMetadata } from '../adapters/youtube.js';

export class MusicPurifierError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'MusicPurifierError';
  }
}

export function makeMusicTrackKey(platform: Platform, trackId: string): string {
  return `${platform}:${trackId}`;
}

export const MUSIC_CATEGORY_LABELS: Record<MusicContentCategory, string> = {
  song: '歌曲/音频',
  mv: '官方 MV',
  live: '现场 Live',
  cover: '翻唱 Cover',
  instrumental: '器乐/纯音乐',
  soundtrack: '影视/游戏原声',
  podcast: '播客/访谈',
  vlog: 'Vlog/日常',
  tutorial: '教程/乐理教学',
  commentary: '乐评/解说/Reaction',
  gaming: '游戏视频',
  comedy: '鬼畜/搞笑/脱口秀',
  shorts: '短视频/片段',
  other: '其他内容',
};

const NON_MUSIC_PATTERNS: Array<{
  re: RegExp;
  category: MusicContentCategory;
  reason: string;
  confidence: number;
}> = [
  {
    re: /(?:^|[\s\[\]【】()（）\-_|])(?:reaction|reacts?\s+to|first\s+time\s+hearing|反应视频|初听反应|试听反应|锐评|乐评|拉片|深度解析|鉴赏|测评|评测|开箱|unboxing|review|tier\s*list|盘点|吐槽|解说|影评|剧评|电影解说|速看|杂谈|八卦|新闻|时政|财经|科普|历史讲解)(?:$|[\s\[\]【】()（）\-_|!！?？:：])/i,
    category: 'commentary',
    reason: '标题含乐评/反应/测评/解说类关键词',
    confidence: 0.9,
  },
  {
    re: /(?:教程|教学|手把手|零基础|怎么弹|怎么唱|声乐课|吉他课|钢琴课|编曲课|混音教程|上手体验|避坑|干货|(?<![a-z])tutorial(?![a-z])|how\s+to\s+play|guitar\s+lesson|piano\s+lesson|vocal\s+coach|(?<![a-z])walkthrough(?![a-z])|(?<![a-z])coding(?![a-z])|(?<![a-z])programming(?![a-z])|装机|代码教程)/i,
    category: 'tutorial',
    reason: '标题含教学/教程/攻略类关键词',
    confidence: 0.9,
  },
  {
    re: /(?:播客|(?<![a-z])podcast(?![a-z])|(?<![a-z])interview(?![a-z])|专访|访谈|对谈|圆桌|聊天室|有声书|听书|(?<![a-z])audiobook(?![a-z])|(?<![a-z])q&a(?![a-z])|(?<![a-z])ama(?![a-z])|直播回放|直播录像|直播切片|完整回放)/i,
    category: 'podcast',
    reason: '标题含播客/访谈/直播回放类关键词',
    confidence: 0.88,
  },
  {
    re: /(?:^|[\s\[\]【】()（）\-_|])(?:vlog|日常记录|探店|吃播|美食制作|做饭|穿搭|美妆|健身打卡|撸铁|试驾|旅游日记|day\s+in\s+(?:my|the)\s+life|get\s+ready\s+with\s+me|grwm|cooking|recipe|workout\s+routine)(?:$|[\s\[\]【】()（）\-_|!！?？])/i,
    category: 'vlog',
    reason: '标题含 Vlog/生活日常类关键词',
    confidence: 0.9,
  },
  {
    re: /(?:游戏实况|(?<![a-z])gameplay(?![a-z])|(?<![a-z])playthrough(?![a-z])|let'?s\s+play|通关攻略|速通|(?<![a-z])speedrun(?![a-z])|集锦|五杀|高能操作|原神攻略|英雄联盟解说|王者荣耀教学|minecraft\s+survival)/i,
    category: 'gaming',
    reason: '标题含游戏实况/攻略类关键词',
    confidence: 0.9,
  },
  {
    re: /(?:鬼畜|整活|恶搞|沙雕|段子|相声|评书|脱口秀|小品|stand-?up\s+comedy|(?<![a-z])prank(?![a-z])|meme\s+compilation|搞笑合集|名场面合集)/i,
    category: 'comedy',
    reason: '标题含鬼畜/搞笑/相声脱口秀类关键词',
    confidence: 0.88,
  },
  {
    re: /(?:助眠白噪音|白噪音|white\s+noise|rain\s+sounds|(?<![a-z])asmr(?![a-z])|学习陪伴|study\s+with\s+me|(?<![a-z])pomodoro(?![a-z])|番茄钟)/i,
    category: 'other',
    reason: '标题含白噪音/ASMR/学习陪伴类非歌曲内容',
    confidence: 0.86,
  },
];

const MUSIC_CHANNEL_RE =
  /(?:综艺音乐|variety\s*music|音乐频道|music\s*channel|音乐官方|music\s*official|唱片|records\b|entertainment\s*music|hitsong)/i;

const STRONG_MUSIC_TITLE_PATTERNS: Array<{
  re: RegExp;
  category: MusicContentCategory;
  reason: string;
  confidence: number;
}> = [
  {
    re: /(?:official\s+(?:music\s+)?video|official\s+mv|官方\s*mv|完整版\s*mv|高画质\s*mv|4k\s*mv|音乐录影带)/i,
    category: 'mv',
    reason: '包含官方 MV 标识',
    confidence: 0.94,
  },
  {
    re: /(?:official\s+audio|official\s+lyric\s+video|lyric\s+video|visualizer|官方音频|官方歌词版|无损纯享|纯享版|纯享|录音室版|hi-?res|flac|无损音质)/i,
    category: 'song',
    reason: '包含官方音频/纯享/无损音乐标识',
    confidence: 0.93,
  },
  {
    re: /(?:the\s+first\s+take|tiny\s+desk\s+concert|colors\s+show|live\s+at|live\s+session|unplugged|演唱会现场|音乐节现场|现场版|live版|声生不息|我是歌手|歌手\d{4}|有歌\d{4}|天赐的声音|我们的歌|时光音乐会|乐队的夏天|中国新说唱|蒙面唱将|跨年晚会.*现场|乐队演奏|丝滑合唱|神仙合唱)/i,
    category: 'live',
    reason: '包含官方 Live / 演唱会 / 音综现场标识',
    confidence: 0.92,
  },
  {
    re: /(?:翻唱|(?<![a-z])cover(?![a-z])|acoustic\s+cover|piano\s+cover|guitar\s+cover|弹唱版|指弹|钢琴版|小提琴版|大提琴版|编曲演奏)/i,
    category: 'cover',
    reason: '包含翻唱或乐器演奏标识',
    confidence: 0.88,
  },
  {
    re: /(?:(?<![a-z])ost(?![a-z])|original\s+soundtrack|theme\s+song|opening\s+theme|ending\s+theme|insert\s+song|主题曲|片尾曲|插曲|片头曲|推广曲|印象曲|(?<![a-z])bgm(?![a-z])|交响乐|symphony|concerto)/i,
    category: 'soundtrack',
    reason: '包含影视/游戏原声或器乐作品标识',
    confidence: 0.9,
  },
];

const LONG_MUSIC_ALLOW_RE =
  /(?:concert|演唱会|音乐会|full\s+album|整张专辑|专辑全辑|歌单|合集|串烧|medley|mix|dj\s+set|live\s+set|交响|symphony|ost|soundtrack|bgm|playlist|歌曲精选|金曲)/i;

const MUSIC_ZONE_RE =
  /^(?:music|音乐|原创音乐|翻唱|演奏|mv|音乐现场|现场|音乐综合|vocaloid·utau|电音|音乐粉丝饭拍)$/i;

const NON_MUSIC_ZONE_MAP: Array<{ re: RegExp; category: MusicContentCategory }> = [
  { re: /^(?:乐评盘点|影视杂谈|影视剪辑)$/i, category: 'commentary' },
  { re: /^(?:音乐教学|知识|科学科普|社科·法律·心理|校园学习|野生技能协会|education|howto & style)$/i, category: 'tutorial' },
  { re: /^(?:游戏|单机游戏|网络游戏|手机游戏|电子竞技|gaming)$/i, category: 'gaming' },
  { re: /^(?:鬼畜|鬼畜调教|搞笑|comedy)$/i, category: 'comedy' },
  { re: /^(?:生活|日常|美食|美食制作|美食侦探|出行|时尚|美妆护肤|汽车|autos & vehicles|travel & events|pets & animals)$/i, category: 'vlog' },
  { re: /^(?:科技|数码|软件应用|计算机技术|science & technology|news & politics|资讯|体育|sports)$/i, category: 'other' },
];

const MUSIC_TAG_RE =
  /(?:^|(?<![a-z]))(?:music|pop\s+music|rock\s+music|hip\s*hop\s+music|electronic\s+music|classical\s+music|independent\s+music|vocal\s+music|soul\s+music|country\s+music|rhythm\s+and\s+blues|music\s+of\s+asia|soundtrack|song|hitsong\d*|official\s+music\s+video|mv|live|pop|rock|jazz|hip-?hop|r&b|classical|acoustic|cover|ost|音乐|歌曲|纯享|合唱|翻唱|演奏|现场|原创音乐|音乐现场|华语音乐|流行音乐|综艺音乐)(?:$|(?![a-z]))/i;

const NON_MUSIC_TAG_RE =
  /(?:(?<![a-z])podcast(?![a-z])|(?<![a-z])vlog(?![a-z])|(?<![a-z])tutorial(?![a-z])|(?<![a-z])review(?![a-z])|(?<![a-z])unboxing(?![a-z])|(?<![a-z])gameplay(?![a-z])|video\s+game\s+culture|lifestyle|(?<![a-z])comedy(?![a-z])|(?<![a-z])news(?![a-z])|(?<![a-z])commentary(?![a-z])|(?<![a-z])technology(?![a-z])|(?<![a-z])tech(?![a-z])|(?<![a-z])politics(?![a-z])|数码|测评|开箱|教程|游戏|鬼畜|影视解说|科普|美食|日常|播客|访谈)/i;

const EPISODE_NUMBER_RE = /(?<![a-z])(?:ep\.?\s*\d{1,3}|episode\s*#?\d+)(?![a-z])/i;

export interface RuleMusicClassification {
  verdict: MusicContentVerdict;
  confidence: number;
  category: MusicContentCategory;
  reason: string;
}

/**
 * Fast, deterministic zero-token heuristic classifier for music vs non-music media.
 * Combines channel authority, YouTube bottom Music Attribution card, video category/zone,
 * tags/Topic Graph, title signals, and duration into multi-signal classification.
 * Clear-cut items are classified immediately; ambiguous YouTube / YT Music / Bilibili
 * items return `UNCERTAIN` so InnerTube metadata enrichment + batch AI can inspect them.
 */
export function classifyTrackMusicByRules(track: CanonicalTrack): RuleMusicClassification {
  const title = (track.title || '').trim();
  const artistsText = (track.artists ?? []).join(' ').trim();
  const channel = (track.channelName || artistsText).trim();
  const zone = (track.videoZone || '').trim();
  const tags = track.videoTags ?? [];
  const tagsJoined = tags.join(' ');
  const combinedText = `${title} ${track.subtitle ?? ''} ${track.album ?? ''}`.trim();
  const durationSec = track.durationMs ? Math.round(track.durationMs / 1000) : undefined;
  const isMixedPlatform =
    isVideoPlatform(track.platform) || track.platform === 'youtube_music';

  // 1. Auto-generated YouTube "- Topic" channels & VEVO (highest authority official music tracks;
  //    never falsely flagged by substrings like "Drama" or "Mama" inside song titles!)
  if (/-\s*topic$/i.test(channel) || /\bvevo\b/i.test(channel)) {
    return {
      verdict: 'MUSIC',
      confidence: 0.97,
      category: /theme\s+song|ost|主题曲|插曲|片尾曲/i.test(combinedText) ? 'soundtrack' : 'song',
      reason: '官方音乐主题频道 (Topic / VEVO)',
    };
  }

  // 2. Pure audio streaming platforms (Spotify, Apple Music, QQ, NetEase, Tidal, Deezer, Qobuz, local)
  if (!isMixedPlatform) {
    if (track.isrc) {
      return {
        verdict: 'MUSIC',
        confidence: 0.98,
        category: 'song',
        reason: '流媒体音乐平台标准音轨 (含 ISRC)',
      };
    }
    if (durationSec && durationSec > 1800 && !LONG_MUSIC_ALLOW_RE.test(combinedText)) {
      return {
        verdict: 'UNCERTAIN',
        confidence: 0.55,
        category: 'podcast',
        reason: '单条时长超过 30 分钟，疑似播客或有声内容',
      };
    }
    return {
      verdict: 'MUSIC',
      confidence: 0.92,
      category: 'song',
      reason: '纯音乐流媒体平台曲目',
    };
  }

  // 3. Hard non-music title patterns (beats accidental song mentions inside reactions/tutorials/vlogs)
  for (const rule of NON_MUSIC_PATTERNS) {
    if (rule.re.test(combinedText)) {
      return {
        verdict: 'NON_MUSIC',
        confidence: rule.confidence,
        category: rule.category,
        reason: rule.reason,
      };
    }
  }

  // 4. Explicit non-music Bilibili sub-zones inside Music (e.g. 乐评盘点, 音乐教学)
  if (zone && /^(?:乐评盘点|音乐教学)$/i.test(zone)) {
    return {
      verdict: 'NON_MUSIC',
      confidence: 0.9,
      category: zone === '音乐教学' ? 'tutorial' : 'commentary',
      reason: `视频分区为非纯听类 (${zone})`,
    };
  }

  // 5. YouTube bottom "Music in this video / 音乐" Content ID attribution card
  if (
    track.videoMusicAttribution &&
    (!durationSec ||
      (durationSec >= 35 && durationSec <= 900) ||
      LONG_MUSIC_ALLOW_RE.test(combinedText))
  ) {
    const inferredCat: MusicContentCategory = /mv|official\s+video/i.test(title)
      ? 'mv'
      : /live|现场|演唱|合唱|有歌|歌手|声生不息|first\s+take/i.test(title)
        ? 'live'
        : /theme\s+song|ost|主题曲|插曲|片尾曲/i.test(title)
          ? 'soundtrack'
          : 'song';
    return {
      verdict: 'MUSIC',
      confidence: 0.95,
      category: inferredCat,
      reason: `视频底部含官方音乐版权信息 (${track.videoMusicAttribution})`,
    };
  }

  // 6. Official music record labels / curated music channels / variety music channels
  if (
    track.isOfficialChannel ||
    isOfficialMusicChannel(channel) ||
    MUSIC_CHANNEL_RE.test(channel)
  ) {
    if (!NON_MUSIC_TAG_RE.test(tagsJoined)) {
      return {
        verdict: 'MUSIC',
        confidence: 0.93,
        category: /mv|official\s+video/i.test(title)
          ? 'mv'
          : /live|现场|first\s+take|合唱|演唱|有歌|歌手|声生不息/i.test(title)
            ? 'live'
            : 'song',
        reason: `官方唱片/音乐频道发布 (${channel || 'Official'})`,
      };
    }
  }

  // 7. Explicit music markers in title
  for (const rule of STRONG_MUSIC_TITLE_PATTERNS) {
    if (rule.re.test(combinedText)) {
      return {
        verdict: 'MUSIC',
        confidence: rule.confidence,
        category: rule.category,
        reason: rule.reason,
      };
    }
  }

  // 8. Duration outliers on video / YT Music platforms
  if (durationSec !== undefined && durationSec > 0 && durationSec < 35) {
    return {
      verdict: 'NON_MUSIC',
      confidence: 0.8,
      category: 'shorts',
      reason: `时长仅 ${durationSec} 秒且无音乐特征，疑似短视频片段`,
    };
  }
  if (durationSec !== undefined && durationSec > 1500 && !LONG_MUSIC_ALLOW_RE.test(combinedText)) {
    return {
      verdict: 'NON_MUSIC',
      confidence: 0.82,
      category: 'podcast',
      reason: `时长达 ${Math.round(durationSec / 60)} 分钟且无演唱会/合集标识，疑似长视频或播客`,
    };
  }

  // 9. Video category / zone signals (YouTube categoryId=10 "Music" or Bilibili music/non-music zones)
  const hasMusicTag = tags.some((t) => MUSIC_TAG_RE.test(t));
  const hasNonMusicTag = tags.some((t) => NON_MUSIC_TAG_RE.test(t));

  if (zone) {
    if (
      MUSIC_ZONE_RE.test(zone) &&
      !hasNonMusicTag &&
      (!durationSec || (durationSec >= 45 && durationSec <= 780) || LONG_MUSIC_ALLOW_RE.test(combinedText))
    ) {
      const zoneCat: MusicContentCategory = /^mv$/i.test(zone)
        ? 'mv'
        : /现场/i.test(zone)
          ? 'live'
          : /翻唱/i.test(zone)
            ? 'cover'
            : /演奏/i.test(zone)
              ? 'instrumental'
              : 'song';
      return {
        verdict: 'MUSIC',
        confidence: 0.89,
        category: zoneCat,
        reason: `视频分区为音乐类 (${zone}) 且时长符合曲目特征`,
      };
    }

    for (const nonMusicZone of NON_MUSIC_ZONE_MAP) {
      if (nonMusicZone.re.test(zone) && !hasMusicTag) {
        return {
          verdict: 'NON_MUSIC',
          confidence: 0.85,
          category: nonMusicZone.category,
          reason: `视频分区为非音乐类 (${zone})`,
        };
      }
    }
  }

  // 10. YouTube Music standard songs often have an album field & standard song duration (1.5-10 min)
  if (
    track.platform === 'youtube_music' &&
    track.album &&
    track.album.trim().length > 0 &&
    (!durationSec || (durationSec >= 75 && durationSec <= 600))
  ) {
    return {
      verdict: 'MUSIC',
      confidence: 0.9,
      category: 'song',
      reason: 'YouTube Music 标准专辑曲目',
    };
  }

  // 11. Video tags & YouTube Topic Graph signals
  if (tags.length > 0) {
    if (hasNonMusicTag && !hasMusicTag) {
      return {
        verdict: 'NON_MUSIC',
        confidence: 0.82,
        category: 'other',
        reason: '视频标签/主题指向非音乐内容',
      };
    }
    if (
      hasMusicTag &&
      !hasNonMusicTag &&
      (!durationSec || (durationSec >= 55 && durationSec <= 720))
    ) {
      return {
        verdict: 'MUSIC',
        confidence: 0.86,
        category: 'song',
        reason: '视频标签/主题指向音乐内容且时长符合歌曲区间',
      };
    }
  }

  // 12. Long episode-numbered videos without music signals (e.g. "EP12" > 15 min)
  if (EPISODE_NUMBER_RE.test(combinedText) && durationSec && durationSec >= 900) {
    return {
      verdict: 'NON_MUSIC',
      confidence: 0.82,
      category: 'podcast',
      reason: '含期数编号 (EP) 且时长较长，疑似播客或非音乐节目',
    };
  }

  // 13. Ambiguous video/YT Music item -> leave UNCERTAIN for InnerTube Music Card check + AI batch classifier
  return {
    verdict: 'UNCERTAIN',
    confidence: 0.5,
    category: 'other',
    reason: '标题缺少明确音乐/非音乐标识，建议启用 AI 深度甄别或人工确认',
  };
}

function buildOpenAiClient(settings: AiSettings): OpenAI {
  const baseURL =
    settings.mode === 'ollama'
      ? settings.baseUrl?.trim() || 'http://127.0.0.1:11434/v1'
      : settings.baseUrl?.trim() || 'https://api.openai.com/v1';

  const apiKey =
    settings.mode === 'ollama'
      ? settings.apiKey?.trim() || 'ollama'
      : settings.apiKey?.trim() || '';

  return new OpenAI({
    baseURL,
    apiKey,
    timeout: 45_000,
    maxRetries: 1,
  });
}

function extractJsonBlock(raw: string): string {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    return trimmed.slice(firstBrace, lastBrace + 1);
  }
  return trimmed;
}

function isUnsupportedResponseFormatError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: unknown }).status;
  if (status === 400 || status === 422) return true;
  const msg = err instanceof Error ? err.message : String(err);
  if (/\b(401|403|429|500|502|503|504)\b|timeout|timed out|ECONNREFUSED|ENOTFOUND|ECONNRESET|AbortError/i.test(msg)) {
    return false;
  }
  return /response_format|json_object|unsupported.*format|HTTP 400|HTTP 422/i.test(msg);
}

/**
 * Batch-classifies ambiguous YouTube / YouTube Music / Bilibili items using the
 * user's configured LLM (OpenAI-compatible cloud API or local Ollama).
 */
export async function classifyTracksMusicWithLlm(
  settings: AiSettings,
  tracks: CanonicalTrack[],
): Promise<Map<string, RuleMusicClassification>> {
  const resultMap = new Map<string, RuleMusicClassification>();
  if (settings.mode === 'disabled' || tracks.length === 0) {
    return resultMap;
  }

  const client = buildOpenAiClient(settings);
  const model = settings.model?.trim() || (settings.mode === 'ollama' ? 'qwen2.5:3b' : 'gpt-4o-mini');

  const systemPrompt = [
    '你是专业音乐内容甄别专家，专门帮助用户清理混杂在 YouTube、YouTube Music 与 Bilibili 歌单/收藏夹里的非音乐视频。',
    '判断标准：',
    '1. 属于 MUSIC（音乐）的内容：歌曲原唱音频、官方 MV、演唱会/音乐节/音综 Live 现场、翻唱 Cover、乐器演奏/钢琴版/纯音乐、影视游戏 OST/BGM、录音室试听/Hi-Res 音乐搬运。',
    '2. 属于 NON_MUSIC（非音乐）的内容：播客、人物访谈、Vlog 日常、数码/产品测评开箱、乐理/乐器教学教程、歌曲 Reaction 反应视频、乐评/科普/杂谈解说、游戏实况攻略、影视解说速看、鬼畜搞笑恶搞、相声脱口秀、新闻资讯、白噪音/ASMR、非音乐短视频。',
    '   特别注意：哪怕标题里提到了著名歌手或歌名，只要本质是「乐评/解说/Reaction/教学/采访/八卦/鬼畜」（如"深度解析周杰伦为什么封神"、"外国人初听陈奕迅反应"、"晴天吉他保姆级教学"），必须判为 NON_MUSIC！',
    '3. 若根据标题、UP主/频道名和时长实在无法确定，再判为 UNCERTAIN。',
    'category 只能取以下枚举之一：song, mv, live, cover, instrumental, soundtrack, podcast, vlog, tutorial, commentary, gaming, comedy, shorts, other。',
    '严格返回合法 JSON，不要输出任何额外解释，格式如下：',
    '{"results":[{"index":0,"verdict":"MUSIC","confidence":0.92,"category":"mv","reason":"官方原唱 MV"}]}',
  ].join('\n');

  const BATCH_SIZE = 25;
  for (const batch of chunkArray(tracks, BATCH_SIZE)) {
    const payload = {
      items: batch.map((t, idx) => ({
        index: idx,
        platform: t.platform,
        title: t.title,
        channelOrArtists: t.channelName || t.artists.join(', '),
        ...(t.album ? { album: t.album } : {}),
        ...(t.durationMs ? { durationSec: Math.round(t.durationMs / 1000) } : {}),
        ...(t.videoZone ? { categoryOrZone: t.videoZone } : {}),
        ...(t.videoMusicAttribution ? { musicAttributionCard: t.videoMusicAttribution } : {}),
        ...(t.videoTags && t.videoTags.length > 0 ? { tags: t.videoTags.slice(0, 8) } : {}),
      })),
    };

    try {
      let completion;
      try {
        completion = await client.chat.completions.create({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        });
      } catch (firstErr) {
        if (!isUnsupportedResponseFormatError(firstErr)) throw firstErr;
        completion = await client.chat.completions.create({
          model,
          temperature: 0.1,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: JSON.stringify(payload) },
          ],
        });
      }

      const content = completion.choices[0]?.message?.content;
      if (!content) continue;
      const parsed = JSON.parse(extractJsonBlock(content)) as {
        results?: Array<{
          index?: number;
          verdict?: string;
          confidence?: number;
          category?: string;
          reason?: string;
        }>;
      };

      for (const row of parsed.results ?? []) {
        if (typeof row.index !== 'number' || row.index < 0 || row.index >= batch.length) continue;
        const track = batch[row.index]!;
        const vParsed = MusicContentVerdictSchema.safeParse(row.verdict);
        if (!vParsed.success) continue;
        const cParsed = MusicContentCategorySchema.safeParse(row.category);
        const category: MusicContentCategory = cParsed.success
          ? cParsed.data
          : vParsed.data === 'MUSIC'
            ? 'song'
            : 'other';
        const conf =
          typeof row.confidence === 'number' && Number.isFinite(row.confidence)
            ? Math.min(1, Math.max(0, row.confidence))
            : 0.8;
        const reason =
          typeof row.reason === 'string' && row.reason.trim()
            ? row.reason.trim().slice(0, 200)
            : vParsed.data === 'MUSIC'
              ? 'AI 识别为音乐内容'
              : vParsed.data === 'NON_MUSIC'
                ? 'AI 识别为非音乐内容'
                : 'AI 判定为边界待确认内容';

        resultMap.set(makeMusicTrackKey(track.platform, track.trackId), {
          verdict: vParsed.data,
          confidence: conf,
          category,
          reason,
        });
      }
    } catch {
      // Non-fatal: items not classified by LLM gracefully retain rule classification
    }
  }

  return resultMap;
}

function rowToDto(
  row: typeof mediaMusicClassifications.$inferSelect,
): MusicContentClassificationDto {
  const verdict = MusicContentVerdictSchema.safeParse(row.verdict).success
    ? (row.verdict as MusicContentVerdict)
    : 'UNCERTAIN';
  const category = MusicContentCategorySchema.safeParse(row.category).success
    ? (row.category as MusicContentCategory)
    : 'other';
  const source: MusicContentSource =
    row.source === 'MANUAL' || row.source === 'AI' ? row.source : 'RULE';

  return {
    trackKey: row.trackKey,
    platform: row.platform as Platform,
    trackId: row.trackId,
    verdict,
    confidence: row.confidence,
    category,
    reason: row.reason,
    source,
    updatedAt: row.updatedAt,
  };
}

function loadCachedClassifications(
  ctx: DbContext,
  trackKeys: string[],
): Map<string, MusicContentClassificationDto> {
  const map = new Map<string, MusicContentClassificationDto>();
  const uniqueKeys = [...new Set(trackKeys)];
  for (const chunk of chunkArray(uniqueKeys, 400)) {
    if (chunk.length === 0) continue;
    const rows = ctx.db
      .select()
      .from(mediaMusicClassifications)
      .where(inArray(mediaMusicClassifications.trackKey, chunk))
      .all();
    for (const row of rows) {
      map.set(row.trackKey, rowToDto(row));
    }
  }
  return map;
}

function upsertClassification(
  ctx: DbContext,
  item: MusicContentClassificationDto,
): void {
  ctx.db
    .insert(mediaMusicClassifications)
    .values({
      trackKey: item.trackKey,
      platform: item.platform,
      trackId: item.trackId,
      verdict: item.verdict,
      confidence: item.confidence,
      category: item.category,
      reason: item.reason,
      source: item.source,
      updatedAt: item.updatedAt,
    })
    .onConflictDoUpdate({
      target: mediaMusicClassifications.trackKey,
      set: {
        verdict: item.verdict,
        confidence: item.confidence,
        category: item.category,
        reason: item.reason,
        source: item.source,
        updatedAt: item.updatedAt,
      },
    })
    .run();
}

export async function classifyTracksMusicContent(
  ctx: DbContext,
  tracks: CanonicalTrack[],
  options: {
    aiSettings: AiSettings;
    useAi?: boolean;
    forceReclassify?: boolean;
  },
): Promise<{
  map: Map<string, MusicContentClassificationDto>;
  aiUsed: boolean;
  aiAvailable: boolean;
  aiClassifiedCount: number;
  cachedCount: number;
}> {
  const now = Date.now();
  const aiAvailable = options.aiSettings.mode !== 'disabled';
  const useAi = (options.useAi ?? true) && aiAvailable;
  const forceReclassify = Boolean(options.forceReclassify);

  const uniqueTracks = new Map<string, CanonicalTrack>();
  for (const t of tracks) {
    const key = makeMusicTrackKey(t.platform, t.trackId);
    if (!uniqueTracks.has(key)) {
      uniqueTracks.set(key, t);
    }
  }

  const cachedMap = loadCachedClassifications(ctx, [...uniqueTracks.keys()]);
  const resultMap = new Map<string, MusicContentClassificationDto>();
  const needsEnrich: CanonicalTrack[] = [];
  const needsAi: CanonicalTrack[] = [];
  let cachedCount = 0;

  for (const [key, track] of uniqueTracks.entries()) {
    const cached = cachedMap.get(key);

    // Manual overrides are always preserved
    if (cached && cached.source === 'MANUAL') {
      resultMap.set(key, cached);
      cachedCount += 1;
      continue;
    }

    // Reuse cached AI classification unless forced
    if (cached && cached.source === 'AI' && !forceReclassify) {
      resultMap.set(key, cached);
      cachedCount += 1;
      continue;
    }

    // Re-evaluate zero-cost heuristic rules so rule improvements automatically heal stale RULE rows
    const ruleRes = classifyTrackMusicByRules(track);

    if (
      cached &&
      cached.source === 'RULE' &&
      !forceReclassify &&
      cached.verdict === ruleRes.verdict &&
      cached.category === ruleRes.category &&
      cached.reason === ruleRes.reason &&
      (cached.verdict !== 'UNCERTAIN' || !useAi)
    ) {
      resultMap.set(key, cached);
      cachedCount += 1;
      continue;
    }

    const ruleDto: MusicContentClassificationDto = {
      trackKey: key,
      platform: track.platform,
      trackId: track.trackId,
      verdict: ruleRes.verdict,
      confidence: ruleRes.confidence,
      category: ruleRes.category,
      reason: ruleRes.reason,
      source: 'RULE',
      updatedAt: now,
    };
    resultMap.set(key, ruleDto);

    const isMixed = isVideoPlatform(track.platform) || track.platform === 'youtube_music';
    const isYtLike = track.platform === 'youtube' || track.platform === 'youtube_music';
    if (
      ruleRes.verdict === 'UNCERTAIN' &&
      isYtLike &&
      !track.videoMusicAttribution &&
      /^[A-Za-z0-9_-]{11}$/.test(track.trackId)
    ) {
      needsEnrich.push(track);
      continue;
    }

    const shouldAskAi =
      useAi &&
      (ruleRes.verdict === 'UNCERTAIN' ||
        (forceReclassify && isMixed && ruleRes.confidence < 0.95));

    if (shouldAskAi) {
      needsAi.push(track);
    } else {
      upsertClassification(ctx, ruleDto);
    }
  }

  // Multi-signal enrichment for ambiguous YouTube / YT Music videos:
  // Inspect YouTube's bottom "Music in this video / 音乐" Content ID attribution card & hashtags (0 API quota!)
  if (needsEnrich.length > 0) {
    const toProbe = needsEnrich.slice(0, 35);
    const overflow = needsEnrich.slice(35);
    const PROBE_CONCURRENCY = 5;

    for (const chunk of chunkArray(toProbe, PROBE_CONCURRENCY)) {
      await Promise.all(
        chunk.map(async (track) => {
          const key = makeMusicTrackKey(track.platform, track.trackId);
          const meta = await inspectYouTubeVideoMusicMetadata(track.trackId);
          const enriched: CanonicalTrack = meta
            ? {
                ...track,
                ...(meta.musicAttribution ? { videoMusicAttribution: meta.musicAttribution } : {}),
                ...(meta.videoZone && !track.videoZone ? { videoZone: meta.videoZone } : {}),
                ...(meta.tags && meta.tags.length > 0
                  ? {
                      videoTags: Array.from(new Set([...(track.videoTags ?? []), ...meta.tags])).slice(
                        0,
                        16,
                      ),
                    }
                  : {}),
              }
            : track;

          const reRule = classifyTrackMusicByRules(enriched);
          const reDto: MusicContentClassificationDto = {
            trackKey: key,
            platform: enriched.platform,
            trackId: enriched.trackId,
            verdict: reRule.verdict,
            confidence: reRule.confidence,
            category: reRule.category,
            reason: reRule.reason,
            source: 'RULE',
            updatedAt: Date.now(),
          };
          resultMap.set(key, reDto);

          if (reRule.verdict === 'UNCERTAIN' && useAi) {
            needsAi.push(enriched);
          } else {
            upsertClassification(ctx, reDto);
          }
        }),
      );
    }

    for (const track of overflow) {
      if (useAi) {
        needsAi.push(track);
      } else {
        const dto = resultMap.get(makeMusicTrackKey(track.platform, track.trackId));
        if (dto) upsertClassification(ctx, dto);
      }
    }
  }

  let aiClassifiedCount = 0;
  let aiUsed = false;

  if (needsAi.length > 0 && useAi) {
    aiUsed = true;
    const llmResults = await classifyTracksMusicWithLlm(options.aiSettings, needsAi);
    const doneAt = Date.now();
    for (const track of needsAi) {
      const key = makeMusicTrackKey(track.platform, track.trackId);
      const llmHit = llmResults.get(key);
      if (llmHit) {
        const dto: MusicContentClassificationDto = {
          trackKey: key,
          platform: track.platform,
          trackId: track.trackId,
          verdict: llmHit.verdict,
          confidence: llmHit.confidence,
          category: llmHit.category,
          reason: llmHit.reason,
          source: 'AI',
          updatedAt: doneAt,
        };
        resultMap.set(key, dto);
        upsertClassification(ctx, dto);
        aiClassifiedCount += 1;
      } else {
        // Persist fallback rule verdict so we don't lose state
        const fallback = resultMap.get(key);
        if (fallback) upsertClassification(ctx, fallback);
      }
    }
  }

  return {
    map: resultMap,
    aiUsed,
    aiAvailable,
    aiClassifiedCount,
    cachedCount,
  };
}

export function saveManualMusicOverrides(
  ctx: DbContext,
  input: MusicPurifyOverrideRequestInput,
): MusicPurifyOverrideResultDto {
  const now = Date.now();
  const saved: MusicContentClassificationDto[] = [];

  for (const item of input.overrides) {
    const trackKey = makeMusicTrackKey(item.platform, item.trackId);
    const category: MusicContentCategory =
      item.category ?? (item.verdict === 'MUSIC' ? 'song' : 'other');
    const reason =
      item.reason?.trim() ||
      (item.verdict === 'MUSIC'
        ? '用户手动标记为音乐'
        : item.verdict === 'NON_MUSIC'
          ? '用户手动标记为非音乐'
          : '用户重置为待确认');

    const dto: MusicContentClassificationDto = {
      trackKey,
      platform: item.platform,
      trackId: item.trackId,
      verdict: item.verdict,
      confidence: 1,
      category,
      reason,
      source: 'MANUAL',
      updatedAt: now,
    };
    upsertClassification(ctx, dto);
    saved.push(dto);
  }

  return {
    updated: saved.length,
    items: saved,
  };
}

export async function scanPlaylistForMusicPurification(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  input: MusicPurifyScanRequestInput,
): Promise<MusicPurifyScanResponseDto> {
  let accountCtx;
  try {
    accountCtx = syncService.loadAccountContext(input.accountId);
  } catch (err) {
    throw new MusicPurifierError(err instanceof Error ? err.message : String(err), 404);
  }

  const adapter = adapters.get(accountCtx.platform);
  const videoCacheKey = isVideoPlatform(accountCtx.platform)
    ? `${accountCtx.id}:${input.playlistId}`
    : null;
  const VIDEO_CACHE_REUSE_TTL_MS = 5 * 60 * 1000;

  let allTracks: CanonicalTrack[] | null = null;
  if (videoCacheKey && !input.forceReclassify) {
    const cachedRow = ctx.db
      .select()
      .from(videoPlaylistCache)
      .where(eq(videoPlaylistCache.cacheKey, videoCacheKey))
      .get();
    if (cachedRow && Date.now() - cachedRow.fetchedAt < VIDEO_CACHE_REUSE_TTL_MS) {
      try {
        const parsed = JSON.parse(cachedRow.videosJson) as CanonicalTrack[];
        if (Array.isArray(parsed)) {
          allTracks = parsed;
        }
      } catch {
        // ignore corrupted cache
      }
    }
  }

  if (!allTracks) {
    allTracks = await adapter.getPlaylistTracks(accountCtx, input.playlistId);
    if (videoCacheKey) {
      try {
        ctx.db
          .insert(videoPlaylistCache)
          .values({
            cacheKey: videoCacheKey,
            videosJson: JSON.stringify(allTracks),
            fetchedAt: Date.now(),
          })
          .onConflictDoUpdate({
            target: videoPlaylistCache.cacheKey,
            set: {
              videosJson: JSON.stringify(allTracks),
              fetchedAt: Date.now(),
            },
          })
          .run();
      } catch {
        // Non-fatal cache write error
      }
    }
  }
  const tracks =
    input.maxItems && allTracks.length > input.maxItems
      ? allTracks.slice(0, input.maxItems)
      : allTracks;

  const aiSettings = syncService.getAiSettings();
  const { map, aiUsed, aiAvailable, aiClassifiedCount, cachedCount } =
    await classifyTracksMusicContent(ctx, tracks, {
      aiSettings,
      useAi: input.useAi ?? true,
      forceReclassify: input.forceReclassify ?? false,
    });

  let musicCount = 0;
  let nonMusicCount = 0;
  let uncertainCount = 0;
  let manualCount = 0;

  const items: MusicPurifyItemDto[] = tracks.map((track) => {
    const key = makeMusicTrackKey(track.platform, track.trackId);
    const cls = map.get(key) ?? {
      trackKey: key,
      platform: track.platform,
      trackId: track.trackId,
      verdict: 'UNCERTAIN' as const,
      confidence: 0.5,
      category: 'other' as const,
      reason: '未分类',
      source: 'RULE' as const,
      updatedAt: Date.now(),
    };
    if (cls.verdict === 'MUSIC') musicCount += 1;
    else if (cls.verdict === 'NON_MUSIC') nonMusicCount += 1;
    else uncertainCount += 1;
    if (cls.source === 'MANUAL') manualCount += 1;
    return { track, classification: cls };
  });

  return {
    accountId: accountCtx.id,
    accountName: accountCtx.displayName,
    platform: accountCtx.platform,
    playlistId: input.playlistId,
    playlistName: input.playlistName?.trim() || input.playlistId,
    total: items.length,
    musicCount,
    nonMusicCount,
    uncertainCount,
    manualCount,
    aiClassifiedCount,
    cachedCount,
    aiAvailable,
    aiUsed,
    ...(aiAvailable && aiSettings.model ? { aiModel: aiSettings.model } : {}),
    items,
  };
}

export async function extractPureMusicToPlaylist(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  transferService: PlaylistTransferService,
  input: MusicPurifyExtractRequestInput,
): Promise<MusicPurifyExtractResultDto> {
  let sourceAccount;
  let targetAccount;
  try {
    sourceAccount = syncService.loadAccountContext(input.sourceAccountId);
    targetAccount = syncService.loadAccountContext(input.targetAccountId);
  } catch (err) {
    throw new MusicPurifierError(err instanceof Error ? err.message : String(err), 404);
  }

  const targetAdapter = adapters.get(targetAccount.platform);
  const createNew = Boolean(input.createNewPlaylist);
  let targetPlaylistId = input.targetPlaylistId?.trim() || '';
  let targetPlaylistName = input.newPlaylistName?.trim() || targetPlaylistId;
  let createdNewPlaylist = false;

  if (createNew) {
    const name = input.newPlaylistName?.trim();
    if (!name) {
      throw new MusicPurifierError('请输入要新建的纯音乐歌单名称', 400);
    }
    if (typeof targetAdapter.createPlaylist !== 'function') {
      throw new MusicPurifierError(
        `目标平台 (${targetAccount.platform}) 暂不支持自动新建歌单，请先在平台上手动建好歌单后选择追加写入`,
        400,
      );
    }
    const created = await targetAdapter.createPlaylist(targetAccount, {
      name,
      description: 'Created by Tunesync AI Music Purifier',
      isPublic: input.newPlaylistPublic ?? false,
    });
    targetPlaylistId = created.id;
    targetPlaylistName = created.name || name;
    createdNewPlaylist = true;
  } else if (!targetPlaylistId) {
    throw new MusicPurifierError('请选择目标歌单或勾选新建独立歌单', 400);
  }

  const uniqueRequestedIds = [...new Set(input.trackIds.map((id) => id.trim()).filter(Boolean))];
  if (uniqueRequestedIds.length === 0) {
    throw new MusicPurifierError('请至少选择 1 首确认音乐后再提取', 400);
  }

  // Same-platform direct write (zero matching loss, exact track/video IDs)
  if (sourceAccount.platform === targetAccount.platform) {
    const existingIds = new Set<string>();
    if (!createdNewPlaylist) {
      try {
        const existingTracks = await targetAdapter.getPlaylistTracks(targetAccount, targetPlaylistId);
        for (const t of existingTracks) existingIds.add(t.trackId);
      } catch {
        // Non-fatal if target playlist is empty/new
      }
    }

    const toAdd = uniqueRequestedIds.filter((id) => !existingIds.has(id));
    const alreadyExistsCount = uniqueRequestedIds.length - toAdd.length;
    if (toAdd.length > 0) {
      await targetAdapter.addTracks(targetAccount, targetPlaylistId, toAdd);
    }

    // Persist selected items as MUSIC if not manually overridden
    const existingMap = loadCachedClassifications(
      ctx,
      uniqueRequestedIds.map((id) => makeMusicTrackKey(sourceAccount.platform, id)),
    );
    const now = Date.now();
    for (const id of uniqueRequestedIds) {
      const key = makeMusicTrackKey(sourceAccount.platform, id);
      const prev = existingMap.get(key);
      if (!prev || prev.verdict === 'UNCERTAIN') {
        upsertClassification(ctx, {
          trackKey: key,
          platform: sourceAccount.platform,
          trackId: id,
          verdict: 'MUSIC',
          confidence: 1,
          category: prev?.category ?? 'song',
          reason: '已提取至纯音乐独立歌单',
          source: 'MANUAL',
          updatedAt: now,
        });
      }
    }

    return {
      targetAccountId: targetAccount.id,
      targetPlatform: targetAccount.platform,
      targetPlaylistId,
      targetPlaylistName,
      createdNewPlaylist,
      samePlatformDirect: true,
      requestedCount: uniqueRequestedIds.length,
      addedCount: toAdd.length,
      alreadyExistsCount,
      notFoundCount: 0,
      message: `已成功将 ${toAdd.length} 首纯音乐写入「${targetPlaylistName}」${alreadyExistsCount > 0 ? `（自动跳过已存在 ${alreadyExistsCount} 首）` : ''}`,
    };
  }

  // Cross-platform extraction: match cleaned music tracks to target platform and commit
  const selectedIdSet = new Set(uniqueRequestedIds);
  let selectedTracks: CanonicalTrack[] = (input.tracks ?? []).filter((t) =>
    selectedIdSet.has(t.trackId),
  );
  if (selectedTracks.length === 0) {
    const srcAdapter = adapters.get(sourceAccount.platform);
    const allSource = await srcAdapter.getPlaylistTracks(sourceAccount, input.sourcePlaylistId);
    selectedTracks = allSource.filter((t) => selectedIdSet.has(t.trackId));
  }
  if (selectedTracks.length === 0) {
    throw new MusicPurifierError('未找到要提取的曲目元数据，请重新扫描后再试', 400);
  }

  const parsedTracks = selectedTracks.map((t, idx) => {
    const cleaned = isVideoPlatform(t.platform) ? cleanVideoTrackForMusicSync(t) : t;
    return {
      index: idx,
      title: cleaned.title,
      artists: cleaned.artists,
      album: cleaned.album,
      durationMs: cleaned.durationMs,
      isrc: cleaned.isrc,
    };
  });

  // Match in chunks of 500 (TransferMatchRequest limit)
  const matchedTargetIds: string[] = [];
  let alreadyExistsCount = 0;
  let notFoundCount = 0;

  for (const chunk of chunkArray(parsedTracks, 500)) {
    const matchRes = await transferService.matchTransferTracks({
      targetAccountId: targetAccount.id,
      targetPlaylistId,
      versionPolicy: input.versionPolicy ?? 'PREFER_STUDIO',
      ...(input.videoOptions ? { videoOptions: input.videoOptions } : {}),
      tracks: chunk,
    });
    for (const item of matchRes.items) {
      if (item.status === 'ALREADY_EXISTS') {
        alreadyExistsCount += 1;
      } else if (item.selectedCandidate?.track && item.status !== 'NOT_FOUND') {
        matchedTargetIds.push(item.selectedCandidate.track.trackId);
      } else {
        notFoundCount += 1;
      }
    }
  }

  const uniqueMatchedIds = [...new Set(matchedTargetIds)];
  let addedCount = 0;
  if (uniqueMatchedIds.length > 0) {
    const commitRes = await transferService.commitTransferTracks({
      targetAccountId: targetAccount.id,
      targetPlaylistId,
      trackIds: uniqueMatchedIds,
    });
    addedCount = commitRes.addedCount;
    alreadyExistsCount += commitRes.skippedExistingCount;
  }

  return {
    targetAccountId: targetAccount.id,
    targetPlatform: targetAccount.platform,
    targetPlaylistId,
    targetPlaylistName,
    createdNewPlaylist,
    samePlatformDirect: false,
    requestedCount: uniqueRequestedIds.length,
    addedCount,
    alreadyExistsCount,
    notFoundCount,
    message: `跨平台提取完成：写入 ${addedCount} 首到「${targetPlaylistName}」${alreadyExistsCount > 0 ? `，已存在 ${alreadyExistsCount} 首` : ''}${notFoundCount > 0 ? `，未匹配 ${notFoundCount} 首` : ''}`,
  };
}
