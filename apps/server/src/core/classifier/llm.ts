import OpenAI from 'openai';
import {
  LlmRerankOutputSchema,
  type AiSettings,
  type CanonicalTrack,
  type LlmRerankOutput,
  type TrackVersionType,
  type VersionPolicy,
  type VersionPriorityType,
} from '@tunesync/shared';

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

function buildClient(settings: AiSettings): OpenAI {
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
    timeout: 35_000,
    maxRetries: 1,
  });
}

function compactTrack(track: CanonicalTrack) {
  return {
    platform: track.platform,
    title: track.title,
    ...(track.localizedTitles ? { localizedTitles: track.localizedTitles } : {}),
    ...(track.subtitle ? { subtitle: track.subtitle } : {}),
    artists: track.artists,
    ...(track.album ? { album: track.album } : {}),
    ...(track.releaseDate ? { releaseDate: track.releaseDate } : {}),
    ...(track.durationMs ? { durationSec: Math.round(track.durationMs / 1000) } : {}),
    ...(track.isrc ? { isrc: track.isrc } : {}),
    ...(track.channelName ? { channelName: track.channelName } : {}),
    ...(track.isOfficialChannel ? { isOfficialChannel: true } : {}),
    ...(typeof track.videoViewCount === 'number' ? { viewCount: track.videoViewCount } : {}),
    ...(track.videoZone ? { categoryOrZone: track.videoZone } : {}),
    ...(track.videoMusicAttribution ? { musicAttributionCard: track.videoMusicAttribution } : {}),
    ...(track.videoTags && track.videoTags.length > 0 ? { tags: track.videoTags.slice(0, 6) } : {}),
  };
}

function isUnsupportedResponseFormatError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: unknown }).status;
  if (status === 400 || status === 422) {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  if (
    /\b(401|403|429|500|502|503|504)\b|timeout|timed out|ECONNREFUSED|ENOTFOUND|ECONNRESET|AbortError/i.test(
      msg,
    )
  ) {
    return false;
  }
  return /response_format|json_object|unsupported.*format|HTTP 400|HTTP 422/i.test(msg);
}

export async function rerankWithLlm(params: {
  settings: AiSettings;
  sourceTrack: CanonicalTrack;
  policy: VersionPolicy;
  desiredVersion: TrackVersionType | 'ANY';
  versionPriorities?: VersionPriorityType[];
  candidates: CanonicalTrack[];
}): Promise<LlmRerankOutput | null> {
  if (params.settings.mode === 'disabled' || params.candidates.length === 0) {
    return null;
  }

  const client = buildClient(params.settings);
  const topCandidates = params.candidates.slice(0, 6);

  const systemPrompt = [
    '你是专业音乐与视频音乐元数据匹配、防山寨翻唱与版本鉴别专家，精通华语、欧美、日韩流行音乐，尤其擅长处理 Spotify / Apple Music 的歌手英文艺名与歌名翻译差异（例如陈势安 = Andrew Tan，张敬轩 = Hins Cheung，古巨基 = Leo Ku，周杰伦 = Jay Chou，陈奕迅 = Eason Chan，周兴哲 = Eric Chou，韦礼安 = WeiBird）以及 Live(现场版)/Studio(录音室版)/Official MV 判别。',
    '规则：',
    '1. 识别源歌曲与每个候选的版本类型：STUDIO(录音室原版)、LIVE(演唱会/音乐节/音综现场)、ACOUSTIC(不插电)、REMIX(混音/DJ/加速)、INSTRUMENTAL(伴奏/纯音乐)、UNKNOWN。',
    '2. 注意华语音综现场（如《我是歌手》《声生不息》《红馆演唱会》《跨年晚会》）即使歌名没写 Live，也属于 LIVE。',
    '3. 注意歌名本身含 Live（如 Live Forever）不算现场版。',
    '4. 简体中文与繁体中文完全等价（如《失踪》=《失蹤》，《浮夸》=《浮誇》，《林忆莲》=《林憶蓮》）；同时识别同一首歌的中英文/粤语/拼音译名（如《晴天》= Sunny Day，《失踪》= Missing，《富士山下》= Under Mount Fuji），以及歌手中英文艺名（如陈势安 = Andrew Tan，林忆莲 = Sandy Lam）。',
    '5. 严禁匹配山寨/同音/增减字翻唱歌手！两位同语种中文歌手如果多一个字、少一个字或同音不同字（例如 姜姜 ≠ 蒋蒋、王菲 ≠ 王菲菲、林俊杰 ≠ 小林俊杰、陈奕迅 ≠ 陈一迅、周杰伦 ≠ 周杰轮、毛不易 ≠ 毛不二），几乎一定是山寨翻唱或完全不同的歌手，必须标为 isCoverOrKaraoke=true 且绝不选中（除非 ISRC 相同或专辑+发行年+时长完全吻合）。',
    '6. 严禁仅因歌手相同就匹配两首不同歌名的歌曲（例如周深的《海藏》与《璀璨冒险人》是完全不同的两首歌，若候选中没有真正匹配的歌曲，selectedCandidateIndex 必须返回 -1）。',
    '7. 严禁选择翻唱、素人 Cover、伴奏、DJ 串烧。对 Bilibili / YouTube 视频候选，综合参考 channelName、isOfficialChannel、viewCount、categoryOrZone、musicAttributionCard 与 tags，歌手官号与唱片公司官方 MV/音源权重最高。',
    '8. 优先按用户给定的 versionPriorities 顺位（若提供）或 versionPolicy / desiredVersion 挑选最合适的候选下标；若顺位 #1 不存在但顺位 #2 存在原唱正版，应选择顺位 #2 而非返回 -1。',
    '仅返回严格合法的 JSON，不要任何额外解释，字段格式如下（请填写真实判断，切勿照抄占位说明）：',
    '{"sourceVersion":"STUDIO|LIVE|ACOUSTIC|REMIX|INSTRUMENTAL|UNKNOWN","selectedCandidateIndex":-1,"confidence":0.0,"isTranslationMatch":false,"reason":"用一句话写出真实匹配或拒绝原因","candidateVersions":[{"index":0,"versionType":"STUDIO","isCoverOrKaraoke":false}]}',
  ].join('\n');

  const userPayload = {
    versionPolicy: params.policy,
    desiredVersion: params.desiredVersion,
    ...(params.versionPriorities && params.versionPriorities.length > 0
      ? { versionPriorities: params.versionPriorities }
      : {}),
    sourceTrack: compactTrack(params.sourceTrack),
    candidates: topCandidates.map((c, index) => ({ index, ...compactTrack(c) })),
  };

  try {
    let completion;
    try {
      completion = await client.chat.completions.create({
        model: params.settings.model || 'qwen2.5:3b',
        temperature: 0.1,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      });
    } catch (firstErr) {
      if (!isUnsupportedResponseFormatError(firstErr)) {
        throw firstErr;
      }
      // Fallback for providers that don't support response_format (HTTP 400/422)
      completion = await client.chat.completions.create({
        model: params.settings.model || 'qwen2.5:3b',
        temperature: 0.1,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: JSON.stringify(userPayload) },
        ],
      });
    }

    const content = completion.choices[0]?.message?.content;
    if (!content) return null;
    const parsedJson = JSON.parse(extractJsonBlock(content));
    const parsed = LlmRerankOutputSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    return parsed.data;
  } catch {
    return null;
  }
}

/**
 * Ask the local/cloud LLM for a CJK artist's international/English stage name on Spotify & Apple Music
 * (e.g., 陈势安 -> ["Andrew Tan"]). Result is cached persistently by SyncService.
 */
export async function resolveArtistAliasesWithLlm(params: {
  settings: AiSettings;
  artistName: string;
  sampleTitle?: string;
}): Promise<string[]> {
  if (params.settings.mode === 'disabled' || !params.artistName.trim()) {
    return [];
  }

  const client = buildClient(params.settings);
  const systemPrompt = [
    '你是音乐元数据专家。给定一位华语/日韩歌手名称（及一首代表作），返回该歌手在 Spotify 和 Apple Music 上常用的英文艺名、拼音名或罗马音名（最多 3 个）。',
    '例如：陈势安 -> ["Andrew Tan"]；张敬轩 -> ["Hins Cheung"]；周兴哲 -> ["Eric Chou"]；古巨基 -> ["Leo Ku"]。',
    '如果不确定，可返回标准拼音或空数组，严禁胡编无关歌手。',
    '仅返回严格 JSON：{"aliases":["Andrew Tan"]}',
  ].join('\n');

  try {
    const completion = await client.chat.completions.create({
      model: params.settings.model || 'qwen2.5:3b',
      temperature: 0.1,
      messages: [
        { role: 'system', content: systemPrompt },
        {
          role: 'user',
          content: JSON.stringify({
            artist: params.artistName,
            sampleSong: params.sampleTitle,
          }),
        },
      ],
    });

    const content = completion.choices[0]?.message?.content;
    if (!content) return [];
    const parsed = JSON.parse(extractJsonBlock(content)) as { aliases?: unknown };
    if (!Array.isArray(parsed.aliases)) return [];
    return parsed.aliases
      .filter((a): a is string => typeof a === 'string' && a.trim().length > 0 && a.trim().length <= 60)
      .map((a) => a.trim())
      .slice(0, 3);
  } catch {
    return [];
  }
}

export async function listOllamaModels(baseUrl = 'http://127.0.0.1:11434/v1'): Promise<string[]> {
  const root = baseUrl.replace(/\/v1\/?$/, '');
  const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!res.ok) {
    throw new Error(`无法连接 Ollama (${root}) HTTP ${res.status}`);
  }
  const data = (await res.json()) as { models?: Array<{ name?: string }> };
  return (data.models ?? []).map((m) => m.name).filter((n): n is string => Boolean(n));
}

export async function testAiSettings(settings: AiSettings): Promise<{
  ok: boolean;
  latencyMs: number;
  message: string;
  sampleOutput?: LlmRerankOutput | null;
}> {
  if (settings.mode === 'disabled') {
    return {
      ok: true,
      latencyMs: 0,
      message: 'AI 引擎当前已关闭，系统将仅使用本地 L1 规则引擎。',
    };
  }

  const started = Date.now();
  const sampleSource: CanonicalTrack = {
    platform: 'qqmusic',
    trackId: 'test-src',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    durationMs: 269000,
  };
  const sampleCandidates: CanonicalTrack[] = [
    {
      platform: 'apple_music',
      trackId: 'cand-live',
      title: 'Sunny Day (Live)',
      artists: ['Jay Chou'],
      album: 'The Invincible Concert Tour',
      durationMs: 312000,
    },
    {
      platform: 'apple_music',
      trackId: 'cand-studio',
      title: 'Sunny Day',
      artists: ['Jay Chou'],
      album: 'Ye Hui Mei',
      durationMs: 269000,
    },
  ];

  const output = await rerankWithLlm({
    settings,
    sourceTrack: sampleSource,
    policy: 'PREFER_STUDIO',
    desiredVersion: 'STUDIO',
    candidates: sampleCandidates,
  });
  const latencyMs = Date.now() - started;

  if (!output) {
    return {
      ok: false,
      latencyMs,
      message: `模型 ${settings.model} 未返回合法的结构化 JSON，请检查地址、API Key 或模型名称。`,
    };
  }

  return {
    ok: true,
    latencyMs,
    message: `连接成功（${latencyMs}ms）：成功识别跨语种译名并选中下标 ${output.selectedCandidateIndex}（${output.reason}）`,
    sampleOutput: output,
  };
}
