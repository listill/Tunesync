import {
  isVideoPlatform,
  resolveRuleVersionPreferences,
  resolveVideoContentPriorities,
  type AiSettings,
  type CanonicalTrack,
  type ClassifierSource,
  type MappingStatus,
  type MatchCandidate,
  type TrackVersionType,
  type VersionPolicy,
  type VersionPriorityType,
  type VideoMatchOptions,
} from '@tunesync/shared';
import type { AccountContext, MusicPlatformAdapter, PlatformCredentials } from '../adapters/base.js';
import {
  classifyTrackByRules,
  cleanTrackTitle,
  extractTitleVariants,
  isUnwantedSpamCandidate,
  normalizeComparable,
  resolveVersionPolicy,
  toSimplifiedChinese,
} from './classifier/rules.js';
import { rerankWithLlm } from './classifier/llm.js';
import {
  checkVideoQualityGate,
  cleanVideoTrackForMusicSync,
  evaluateVideoCandidate,
} from './video-matcher.js';
import {
  detectCjkTokenKnockoff,
  findBlockedCoverArtist,
  stripBenignArtistDecorations,
  type ArtistKnockoffCheckResult,
} from './artist-guard.js';

// High-frequency C-pop / HK / TW / MY / SG / JP / KR artist alias groups for Spotify & Apple Music matching
const ARTIST_ALIAS_GROUPS: string[][] = [
  ['周杰伦', '周杰倫', 'jay chou'],
  ['陈奕迅', '陳奕迅', 'eason chan'],
  ['林俊杰', '林俊傑', 'jj lin'],
  ['邓紫棋', '鄧紫棋', 'g.e.m.', 'gem'],
  ['陈势安', '陳勢安', 'andrew tan'],
  ['张敬轩', '張敬軒', 'hins cheung'],
  ['古巨基', 'leo ku'],
  ['周兴哲', '周興哲', 'eric chou'],
  ['韦礼安', '韋禮安', 'weibird'],
  ['李圣杰', '李聖傑', 'sam lee'],
  ['光良', 'michael wong'],
  ['品冠', 'victor wong'],
  ['王菲', 'faye wong'],
  ['五月天', 'mayday'],
  ['陶喆', 'david tao'],
  ['王力宏', 'leehom wang'],
  ['孙燕姿', '孫燕姿', 'stefanie sun'],
  ['张学友', '張學友', 'jacky cheung'],
  ['刘德华', '劉德華', 'andy lau'],
  ['郭富城', 'aaron kwok'],
  ['黎明', 'leon lai'],
  ['谢霆锋', '謝霆鋒', 'nicholas tse'],
  ['李克勤', 'hacken lee'],
  ['谭咏麟', '譚詠麟', 'alan tam'],
  ['陈百强', '陳百強', 'danny chan'],
  ['林子祥', 'george lam'],
  ['容祖儿', '容祖兒', 'joey yung'],
  ['杨千嬅', '楊千嬅', 'miriam yeung'],
  ['郑秀文', '鄭秀文', 'sammi cheng'],
  ['陈慧琳', '陳慧琳', 'kelly chen'],
  ['梁咏琪', '梁詠琪', 'gigi leung'],
  ['郑中基', '鄭中基', 'ronald cheng'],
  ['许志安', '許志安', 'andy hui'],
  ['苏永康', '蘇永康', 'william so'],
  ['侧田', '側田', 'justin lo'],
  ['卫兰', '衛蘭', 'janice vidal'],
  ['薛凯琪', '薛凱琪', 'fiona sit'],
  ['周柏豪', 'pakho chau'],
  ['谢安琪', '謝安琪', 'kay tse'],
  ['林家谦', '林家謙', 'terence lam'],
  ['张天赋', '張天賦', 'mc cheung', 'mc 張天賦'],
  ['陈慧娴', '陳慧嫻', 'priscilla chan'],
  ['梅艳芳', '梅艷芳', 'anita mui'],
  ['张国荣', '張國榮', 'leslie cheung'],
  ['林忆莲', '林憶蓮', 'sandy lam'],
  ['蔡依林', 'jolin tsai', 'jolin'],
  ['莫文蔚', 'karen mok'],
  ['梁静茹', '梁靜茹', 'fish leong'],
  ['张惠妹', '張惠妹', 'a-mei', 'amei', 'a-mei chang', 'amit'],
  ['张雨生', '張雨生', 'zhang yu sheng', 'chang yu-sheng', 'tom chang'],
  ['丁当', '丁噹', 'della', 'della ding'],
  ['任然', 'ren ran'],
  ['陈粒', '陳粒', 'chen li'],
  ['sia', 'sia furler'],
  ['张韶涵', '張韶涵', 'angela zhang', 'angela chang'],
  ['徐佳莹', '徐佳瑩', 'lala hsu'],
  ['戴佩妮', 'penny tai'],
  ['陈绮贞', '陳綺貞', 'cheer chen'],
  ['卢广仲', '盧廣仲', 'crowd lu'],
  ['杨宗纬', '楊宗緯', 'aska yang'],
  ['毕书尽', '畢書盡', 'bii'],
  ['黄丽玲', '黃麗玲', 'a-lin', 'alin'],
  ['蔡健雅', 'tanya chua'],
  ['彭佳慧', 'julia peng'],
  ['刘若英', '劉若英', 'rene liu'],
  ['萧亚轩', '蕭亞軒', 'elva hsiao'],
  ['李玟', 'coco lee'],
  ['曹格', 'gary chaw'],
  ['张栋梁', '張棟樑', 'nicholas teo'],
  ['林志炫', 'terry lin'],
  ['周华健', '周華健', 'wakin chau'],
  ['张信哲', '張信哲', 'jeff chang'],
  ['庾澄庆', '庾澄慶', 'harlem yu'],
  ['李宗盛', 'jonathan lee'],
  ['罗大佑', '羅大佑', 'lo ta-yu'],
  ['齐秦', '齊秦', 'chyi chin'],
  ['王杰', '王傑', 'dave wang'],
  ['任贤齐', '任賢齊', 'richie jen'],
  ['周传雄', '周傳雄', 'steve chou', '小刚'],
  ['张宇', '張宇', 'phil chang'],
  ['邓丽君', '鄧麗君', 'teresa teng'],
  ['费玉清', '費玉清', 'fei yu-ching'],
  ['李荣浩', '李榮浩', 'ronghao li'],
  ['薛之谦', '薛之謙', 'joker xue'],
  ['毛不易', 'mao buyi'],
  ['胡彦斌', '胡彥斌', 'tiger hu'],
  ['张杰', '張杰', 'jason zhang'],
  ['张靓颖', '張靚穎', 'jane zhang'],
  ['周笔畅', '周筆暢', 'bibi zhou'],
  ['李宇春', 'chris lee'],
  ['张碧晨', '張碧晨', 'diamond zhang', 'zhang bichen'],
  ['郁可唯', 'yisa yu'],
  ['袁娅维', '袁婭維', 'tia ray'],
  ['胡夏', 'hu xia'],
  ['华晨宇', '華晨宇', 'hua chenyu'],
  ['周深', 'zhou shen', 'charlie zhou'],
  ['许嵩', '許嵩', 'vae'],
  ['汪苏泷', '汪蘇瀧', 'silence wang'],
  ['伍佰', 'wu bai'],
  ['张震岳', '張震嶽', 'ayal komod'],
  ['田馥甄', 'hebe tien'],
  ['杨丞琳', '楊丞琳', 'rainie yang'],
  ['萧敬腾', '蕭敬騰', 'jam hsiao'],
  ['林宥嘉', 'yoga lin'],
  ['苏打绿', '蘇打綠', 'sodagreen'],
  ['鱼丁糸', '魚丁糸', 'oaeen'],
  ['吴青峰', '吳青峰', 'wu qing-feng'],
  ['方大同', 'khalil fong'],
  ['告五人', 'accusefive'],
  ['草东没有派对', '草東沒有派對', 'no party for cao dong'],
  ['落日飞车', '落日飛車', 'sunset rollercoaster'],
  ['动力火车', '動力火車', 'power station'],
  ['飞儿乐团', '飛兒樂團', 'f.i.r.'],
  ['信乐团', '信樂團', 'shin'],
  ['苏见信', '蘇見信', 'shin'],
  ['陈粒', '陳粒', 'chen li'],
  ['赵雷', '趙雷', 'zhao lei'],
  ['朴树', '朴樹', 'pu shu'],
  ['李健', 'li jian'],
  ['许巍', '許巍', 'xu wei'],
  ['汪峰', 'wang feng'],
  ['窦唯', '竇唯', 'dou wei'],
  ['万能青年旅店', '萬能青年旅店', 'omnipotent youth society'],
  ['逃跑计划', '逃跑計劃', 'escape plan'],
  ['新裤子', '新褲子', 'new pants'],
  ['房东的猫', '房東的貓', "the landlord's cat"],
  ['凤凰传奇', '鳳凰傳奇', 'phoenix legend'],
  ['王嘉尔', '王嘉爾', 'jackson wang'],
  ['张艺兴', '張藝興', 'lay'],
  ['鹿晗', 'luhan'],
  ['宇多田光', 'utada hikaru', 'hikaru utada'],
  ['米津玄师', '米津玄師', 'kenshi yonezu'],
  ['久石让', '久石讓', 'joe hisaishi'],
  ['坂本龙一', '坂本龍一', 'ryuichi sakamoto'],
  ['万芳', '萬芳', 'wanfang', 'wan fang'],
  ['王心凌', 'cyndi wang'],
  ['孙盛希', '孫盛希', 'shi shi', 'shishi'],
  ['徐佳莹', '徐佳瑩', 'lala hsu'],
  ['蔡健雅', 'tanya chua'],
  ['阿云嘎', '阿雲嘎', 'ayanga'],
  ['刘若英', '劉若英', 'rene liu'],
  ['戴佩妮', 'penny tai'],
  ['陈绮贞', '陳綺貞', 'cheer chen'],
  ['张悬', '張懸', '安溥', 'deserts chang', 'anpu'],
  ['魏如萱', 'waa wei'],
  ['彭佳慧', 'julia peng'],
  ['杨乃文', '楊乃文', 'naiwen yang', 'faith yang'],
  ['许茹芸', '許茹芸', 'valen hsu'],
  ['范玮琪', '范瑋琪', 'fanfan', 'christine fan'],
  ['郭静', '郭靜', 'claire kuo'],
  ['萧亚轩', '蕭亞軒', 'elva hsiao'],
  ['温岚', '溫嵐', 'landy wen'],
  ['李玟', 'coco lee'],
  ['那英', 'na ying'],
  ['韩红', '韓紅', 'han hong'],
  ['李翊君', 'e-jun lee', 'li yijun'],
  ['黄丽玲', '黃麗玲', 'a-lin', 'alin'],
  ['卢广仲', '盧廣仲', 'crowd lu'],
  ['萧煌奇', '蕭煌奇', 'ricky hsiao'],
  ['潘玮柏', '潘瑋柏', 'will pan', 'wilber pan'],
  ['罗志祥', '羅志祥', 'show lo'],
  ['吴克群', '吳克群', 'kenji wu'],
  ['曹格', 'gary chaw'],
  ['陈小春', '陳小春', 'jordan chan'],
  ['郑伊健', '鄭伊健', 'ekin cheng'],
  ['叶倩文', '葉倩文', 'sally yeh'],
  ['关淑怡', '關淑怡', 'shirley kwan'],
  ['王菀之', 'ivana wong'],
  ['连诗雅', '連詩雅', 'shiga lin'],
  ['陈柏宇', '陳柏宇', 'jason chan'],
  ['林奕匡', 'phil lam'],
  ['冯允谦', '馮允謙', 'jay fung'],
  ['单依纯', '單依純', 'shan yichun'],
  ['黄霄雲', '黄霄云', '黃霄雲', 'ghost huang', 'huang xiaoyun'],
  ['刘宇宁', '劉宇寧', '摩登兄弟刘宇宁', 'liu yuning'],
  ['郭顶', '郭頂', 'guo ding'],
  ['颜人中', '顏人中', 'ele yan', 'yan renzhong'],
  ['陈楚生', '陳楚生', 'chen chusheng'],
  ['大张伟', '大張偉', 'wowkie zhang'],
  ['中岛美雪', '中島美雪', 'miyuki nakajima'],
  ['中岛美嘉', '中島美嘉', 'mika nakashima'],
  ['滨崎步', '濱崎步', 'ayumi hamasaki'],
  ['安室奈美惠', 'namie amuro'],
  ['仓木麻衣', '倉木麻衣', 'mai kuraki'],
  ['椎名林檎', 'sheena ringo'],
  ['星野源', 'gen hoshino'],
  ['藤井风', '藤井風', 'fujii kaze'],
  ['爱缪', '愛繆', 'aimyon', 'あいみょん'],
  ['玉置浩二', 'koji tamaki'],
  ['平井坚', '平井堅', 'ken hirai'],
  ['福山雅治', 'masaharu fukuyama'],
  ['山下达郎', '山下達郎', 'tatsuro yamashita'],
  ['竹内玛莉亚', '竹內瑪莉亞', 'mariya takeuchi'],
  ['权志龙', '權志龍', 'g-dragon', 'gdragon'],
  ['李知恩', 'iu', '아이유'],
  ['泰妍', '金泰妍', 'taeyeon', '태연'],
  ['防弹少年团', '防彈少年團', 'bts', '방탄소년단'],
  ['少女时代', '少女時代', "girls' generation", 'snsd', '소녀시대'],
  ['边伯贤', '邊伯賢', 'baekhyun', '백현'],
  ['白艺潾', '白藝潾', 'yerin baek', '백예린'],
  ['英雄联盟', '英雄聯盟', 'league of legends', 'league of legends music'],
  ['周思涵', '阿涵'],
  ['王唯旖', '王呈章'],
];

let artistAliasIndexCache: Map<string, Set<string>> | null = null;
function getArtistAliasIndex(): Map<string, Set<string>> {
  if (artistAliasIndexCache) return artistAliasIndexCache;
  const index = new Map<string, Set<string>>();
  for (const group of ARTIST_ALIAS_GROUPS) {
    const normalizedGroup = new Set(group.map(normalizeComparable));
    for (const alias of normalizedGroup) {
      const existing = index.get(alias);
      if (existing) {
        for (const member of existing) normalizedGroup.add(member);
      }
    }
    for (const alias of normalizedGroup) {
      index.set(alias, normalizedGroup);
    }
  }
  artistAliasIndexCache = index;
  return index;
}

export function buildArtistAliasLookup(
  artistAliases?: Record<string, string[]>,
): Map<string, Set<string>> {
  const lookup = new Map<string, Set<string>>();
  if (!artistAliases) return lookup;

  for (const [key, values] of Object.entries(artistAliases)) {
    if (!Array.isArray(values)) continue;
    const rawGroup = [key, ...values].map((v) => String(v ?? '').trim()).filter(Boolean);
    const normMembers = rawGroup.map(normalizeComparable).filter(Boolean);
    if (normMembers.length < 2) continue;

    const merged = new Set<string>(normMembers);
    for (const member of normMembers) {
      const existing = lookup.get(member);
      if (existing) {
        for (const item of existing) merged.add(item);
      }
    }
    for (const member of merged) {
      lookup.set(member, merged);
    }
  }
  return lookup;
}

export function isKnownArtistName(
  name: string,
  customAliasLookup?: Map<string, Set<string>>,
): boolean {
  const norm = normalizeComparable(name);
  if (!norm || norm.length < 2) return false;
  if (getArtistAliasIndex().has(norm)) return true;
  if (customAliasLookup?.has(norm)) return true;
  return false;
}

export function isCrossScriptArtistPair(artistsA: string[], artistsB: string[]): boolean {
  if (artistsA.length === 0 || artistsB.length === 0) return false;
  const aHasCjk = artistsA.some(hasCjkChars);
  const bHasCjk = artistsB.some(hasCjkChars);
  if (aHasCjk === bHasCjk) return false;
  const latinSide = aHasCjk ? artistsB : artistsA;
  return latinSide.some((a) => /[a-z]/i.test(a));
}

export function hasCjkChars(text: string): boolean {
  return /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(text);
}

export function splitArtistTokens(artist: string): string[] {
  const raw = artist.normalize('NFKC').trim();
  if (!raw) return [];
  const tokens = new Set<string>([raw]);

  // Split explicit collaboration/parenthetical delimiters: "宋雨琦 (YUQI)", "DAOKO×米津玄師"
  const parts = raw
    .split(/\s*(?:×|&|\/|、|；|;|,|\(|\)|（|）|\[|\]|feat\.?|ft\.?)\s*/i)
    .map((p) => p.trim())
    .filter(Boolean);
  for (const p of parts) {
    tokens.add(p);
    // Split mixed Latin+CJK glued artist names like "G.E.M.邓紫棋" -> "G.E.M.", "邓紫棋"
    const latinPart = p.replace(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g, ' ').trim();
    const cjkPart = p.replace(/[A-Za-z0-9._\-\s]+/g, ' ').trim();
    if (latinPart.length >= 2 && cjkPart.length >= 2) {
      tokens.add(latinPart);
      tokens.add(cjkPart);
    }
  }

  return [...tokens];
}

export function getArtistAliases(artist: string, extraAliases: string[] = []): string[] {
  const set = new Set<string>([artist]);
  const aliasIndex = getArtistAliasIndex();
  for (const token of splitArtistTokens(artist)) {
    set.add(token);
    const norm = normalizeComparable(token);
    const group = aliasIndex.get(norm);
    if (group) {
      for (const a of group) set.add(a);
    }
  }
  for (const extra of extraAliases) {
    if (extra.trim()) set.add(extra.trim());
  }
  return [...set];
}

export function getEnglishArtistAlias(artist: string, extraAliases: string[] = []): string | null {
  const all = getArtistAliases(artist, extraAliases);
  const latin = all.find((a) => !hasCjkChars(a) && /[a-z]/i.test(a));
  return latin ?? null;
}

export function getChineseArtistAlias(artist: string, extraAliases: string[] = []): string | null {
  const all = getArtistAliases(artist, extraAliases);
  const cjk = all.find((a) => /[\u4e00-\u9fff]/.test(a));
  return cjk ? toSimplifiedChinese(cjk) : null;
}

function bigrams(str: string): Set<string> {
  const compact = str.replace(/\s+/g, '');
  const set = new Set<string>();
  if (compact.length <= 1) {
    if (compact) set.add(compact);
    return set;
  }
  for (let i = 0; i < compact.length - 1; i++) {
    set.add(compact.slice(i, i + 2));
  }
  return set;
}

export function stringSimilarity(a: string, b: string): number {
  const na = normalizeComparable(a);
  const nb = normalizeComparable(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return Math.max(0.75, ratio);
  }
  const setA = bigrams(na);
  const setB = bigrams(nb);
  let intersect = 0;
  for (const item of setA) {
    if (setB.has(item)) intersect++;
  }
  const dice = (2 * intersect) / (setA.size + setB.size);

  // For short CJK strings (2-4 chars), blend character-level overlap so a 1-char variant never collapses to 0%
  const compactA = na.replace(/\s+/g, '');
  const compactB = nb.replace(/\s+/g, '');
  if (
    hasCjkChars(compactA) &&
    hasCjkChars(compactB) &&
    Math.max(compactA.length, compactB.length) <= 4
  ) {
    const charsA = new Set([...compactA]);
    const charsB = new Set([...compactB]);
    let charHits = 0;
    for (const ch of charsA) {
      if (charsB.has(ch)) charHits++;
    }
    const charSim = (2 * charHits) / (charsA.size + charsB.size);
    return Math.max(dice, charSim * 0.85);
  }

  return dice;
}

const CJK_DIGIT_MAP: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
};

const CJK_UNIT_MAP: Record<string, number> = {
  十: 10,
  百: 100,
  千: 1000,
  万: 10000,
};

function parseChineseNumeralRun(run: string): string {
  // Pure digit-by-digit sequence (e.g. 二零零二 / 一九九九 -> 2002 / 1999)
  if (!/[十百千万]/.test(run)) {
    return [...run].map((ch) => String(CJK_DIGIT_MAP[ch] ?? ch)).join('');
  }
  let total = 0;
  let section = 0;
  let currentDigit = 0;
  let hasDigit = false;

  for (const ch of run) {
    if (ch in CJK_DIGIT_MAP) {
      currentDigit = CJK_DIGIT_MAP[ch]!;
      hasDigit = true;
    } else if (ch in CJK_UNIT_MAP) {
      const unit = CJK_UNIT_MAP[ch]!;
      if (unit === 10000) {
        section = (section + (hasDigit ? currentDigit : 1)) * 10000;
        total += section;
        section = 0;
      } else {
        const factor = hasDigit ? currentDigit : unit === 10 ? 1 : 0;
        section += factor * unit;
      }
      currentDigit = 0;
      hasDigit = false;
    }
  }
  if (hasDigit) {
    section += currentDigit;
  }
  return String(total + section);
}

/**
 * Converts Chinese numerals and fullwidth ASCII digits to standard Arabic digits
 * for title equivalence checks (e.g. "十七歲" <-> "17岁", "一千年以后" <-> "1000年以后",
 * "二零零二年" <-> "2002年", "第一天" <-> "第1天").
 */
export function normalizeChineseNumeralsToArabic(raw: string): string {
  const simplified = toSimplifiedChinese(raw).replace(/[０-９]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0),
  );
  return simplified.replace(/[零〇一二两三四五六七八九十百千万]+/g, (run) =>
    parseChineseNumeralRun(run),
  );
}

export function titleSimilarity(source: CanonicalTrack, candidate: CanonicalTrack): number {
  const sourceTitles = [
    ...extractTitleVariants(source.title),
    ...Object.values(source.localizedTitles ?? {}).flatMap(extractTitleVariants),
  ];
  const candTitles = [
    ...extractTitleVariants(candidate.title),
    ...Object.values(candidate.localizedTitles ?? {}).flatMap(extractTitleVariants),
  ];

  let best = 0;
  for (const st of sourceTitles) {
    for (const ct of candTitles) {
      const sim = stringSimilarity(st, ct);
      if (sim > best) best = sim;

      // Cross-numeral title equivalence (e.g. "17岁" <-> "十七歲", "第1天" <-> "第一天")
      // Only activate when one side uses Arabic/fullwidth digits and the other uses Chinese numerals,
      // and both sides resolve to the exact same numeric sequence so "17岁" never boosts "十八岁".
      const stHasDigits = /[0-9０-９]/.test(st);
      const ctHasDigits = /[0-9０-９]/.test(ct);
      if (stHasDigits !== ctHasDigits) {
        const na = normalizeChineseNumeralsToArabic(st);
        const nb = normalizeChineseNumeralsToArabic(ct);
        const numsA = na.match(/\d+/g)?.join(',') ?? '';
        const numsB = nb.match(/\d+/g)?.join(',') ?? '';
        if (numsA && numsA === numsB) {
          const numSim = stringSimilarity(na, nb);
          if (numSim > best) best = numSim;
        }
      }
    }
  }
  return best;
}

/**
 * Deterministic guardrail: returns true when two tracks are both in the same script
 * (both CJK or both non-CJK) yet have completely unrelated titles, e.g.:
 * - 0% overlap ("海藏" vs "璀璨冒险人", "说谎" vs "全世界谁倾听你")
 * - Short CJK single-char coincidence with 0 shared bigrams ("空杯" vs "莫贪杯", "孔雀" vs "雀跃")
 * - Weak non-contained overlap ("落花雨" vs "撑伞接落花")
 * - Asymmetric substring coincidence on music platforms ("追风赶月的人" vs "追风", "ANGEL" vs "The Cruel Angel's Thesis")
 */
export function areTitlesMutuallyExclusive(
  source: CanonicalTrack,
  candidate: CanonicalTrack,
  precomputedSim?: number,
): boolean {
  const sim = precomputedSim ?? titleSimilarity(source, candidate);
  if (sim >= 0.85) return false;

  const srcClean = normalizeComparable(cleanTrackTitle(source.title));
  const candClean = normalizeComparable(cleanTrackTitle(candidate.title));
  if (!srcClean || !candClean) return false;

  const srcHasCjk = hasCjkChars(srcClean);
  const candHasCjk = hasCjkChars(candClean);
  const sameScript = (srcHasCjk && candHasCjk) || (!srcHasCjk && !candHasCjk);
  if (!sameScript) return false;

  if (sim < 0.3) return true;

  const bothMusicPlatforms =
    !isVideoPlatform(source.platform) && !isVideoPlatform(candidate.platform);
  if (!bothMusicPlatforms) return false;

  const compactA = srcClean.replace(/\s+/g, '');
  const compactB = candClean.replace(/\s+/g, '');
  const contained = compactA.includes(compactB) || compactB.includes(compactA);

  if (srcHasCjk && candHasCjk) {
    if (!contained && Math.min(compactA.length, compactB.length) >= 2) {
      const setA = bigrams(compactA);
      const setB = bigrams(compactB);
      let bigramHits = 0;
      for (const bg of setA) {
        if (setB.has(bg)) bigramHits++;
      }
      if (bigramHits === 0) {
        const charsA = new Set([...compactA]);
        const charsB = new Set([...compactB]);
        let charHits = 0;
        for (const ch of charsA) {
          if (charsB.has(ch)) charHits++;
        }
        if (charHits <= 1) return true;
      }
    }
    if (!contained && sim < 0.42) {
      return true;
    }
  }

  if (contained && sim <= 0.76) {
    const ratio =
      Math.min(compactA.length, compactB.length) / Math.max(compactA.length, compactB.length);
    if (ratio < 0.42) {
      const [shorterNorm, longerNorm] =
        srcClean.length <= candClean.length ? [srcClean, candClean] : [candClean, srcClean];
      const [shorterCompact, longerCompact] =
        compactA.length <= compactB.length ? [compactA, compactB] : [compactB, compactA];
      // Allow legitimate prefix + subtitle/feat/bilingual suffix (e.g. "被动" vs "被动 feat 伍佰",
      // "yes ok" vs "yes ok youth with you 2 theme song", "三角题" vs "三角题 triangle",
      // "半城烟沙" vs "半城烟沙 新天龙八部怀旧服推广曲").
      // Block mid-title coincidences ("angel" inside "the cruel angel s thesis") and continuous CJK
      // phrase collisions ("追风" inside "追风赶月的人" with no space/boundary after the prefix).
      const isCleanPrefixWithBoundary =
        longerNorm.startsWith(`${shorterNorm} `) ||
        (hasCjkChars(shorterCompact) &&
          longerCompact.startsWith(shorterCompact) &&
          /^[a-z0-9]/i.test(longerCompact.slice(shorterCompact.length)));
      if (!isCleanPrefixWithBoundary) {
        return true;
      }
    }
  }

  return false;
}

export function findMissingDuetArtists(
  sourceTrack: CanonicalTrack,
  targetTrack: CanonicalTrack,
  dynamicAliases: string[] = [],
  customAliasLookup?: Map<string, Set<string>>,
): string[] {
  if (sourceTrack.artists.length < 2) return [];

  const dedupeArtists = (rawList: string[], extra: string[] = []): string[] => {
    const out: string[] = [];
    for (const raw of rawList) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const isDup = out.some(
        (existing) => artistSimilarity([existing], [trimmed], extra, customAliasLookup) >= 0.85,
      );
      if (!isDup) out.push(trimmed);
    }
    return out;
  };

  // Deduplicate source & target artists that refer to the same person via aliases (e.g. ["周杰伦", "Jay Chou"])
  const distinctSource = dedupeArtists(sourceTrack.artists, dynamicAliases);
  if (distinctSource.length < 2) return [];

  const distinctTarget = dedupeArtists(targetTrack.artists);

  // If target preserves at least as many distinct artists as source (e.g. "黄铃凯 / 吴青峰" -> "铃凯 / 吴青峰"
  // where a partner uses a stage name or alternate script), it is NOT a duet-to-solo downgrade.
  if (distinctTarget.length >= distinctSource.length) {
    return [];
  }

  // Large ensemble / all-star chorus tracks (4+ artists, e.g. variety show theme songs) are often truncated
  // to the first 5-10 credited artists on Spotify/Apple Music. If >= 3 distinct source artists are still
  // credited on the target, treat it as platform credit truncation rather than a missing duet partner.
  if (distinctSource.length >= 4 && distinctTarget.length >= 3) {
    const matchedCount = distinctTarget.filter(
      (ta) => artistSimilarity([ta], distinctSource, dynamicAliases, customAliasLookup) >= 0.7,
    ).length;
    if (matchedCount >= 3) {
      return [];
    }
  }

  const normTitle = normalizeComparable(targetTrack.title);
  const missing: string[] = [];
  for (const sa of distinctSource) {
    if (artistSimilarity([sa], targetTrack.artists, dynamicAliases, customAliasLookup) >= 0.7) {
      continue;
    }
    const inTitle = getArtistAliases(sa, dynamicAliases).some((al) => {
      const na = normalizeComparable(al);
      return na.length >= 2 && normTitle.includes(na);
    });
    if (!inTitle) {
      missing.push(sa);
    }
  }
  return missing;
}

export function detectArtistKnockoffPair(
  sourceArtists: string[],
  candArtists: string[],
  dynamicAliases: string[] = [],
  customAliasLookup?: Map<string, Set<string>>,
): ArtistKnockoffCheckResult {
  if (sourceArtists.length === 0 || candArtists.length === 0) return { isKnockoff: false };

  const expand = (artist: string, extra: string[] = []): string[] => {
    const base = getArtistAliases(artist, extra);
    if (!customAliasLookup || customAliasLookup.size === 0) return base;
    const set = new Set<string>(base);
    for (const item of base) {
      const norm = normalizeComparable(item);
      if (!norm) continue;
      const customGroup = customAliasLookup.get(norm);
      if (customGroup) {
        for (const alias of customGroup) set.add(alias);
      }
    }
    return [...set];
  };

  const isCjkPunctImpersonator = (srcRaw: string, candRaw: string): boolean => {
    const sTrim = srcRaw.trim();
    const cTrim = candRaw.trim();
    if (!/[\u4e00-\u9fff][.。·•_]+$/.test(cTrim)) return false;
    if (/[.。·•_]+$/.test(sTrim)) return false;
    return normalizeComparable(sTrim) === normalizeComparable(cTrim);
  };

  // Catch NetEase-style punctuation impersonators (e.g. "周杰伦." impersonating "周杰伦")
  for (const sa of sourceArtists) {
    for (const ca of candArtists) {
      if (isCjkPunctImpersonator(sa, ca)) {
        return {
          isKnockoff: true,
          kind: 'LOOKALIKE_CHAR',
          reason: `疑似标点仿冒歌手(${sa.trim()} vs ${ca.trim()})`,
        };
      }
    }
  }

  // If ANY source artist matches ANY candidate artist exactly (including aliases & benign wrappers), NOT a knockoff!
  const candNormSet = new Set<string>();
  const candStrippedSet = new Set<string>();
  for (const ca of candArtists) {
    for (const a2 of expand(ca)) {
      const n2 = normalizeComparable(a2);
      const s2 = stripBenignArtistDecorations(a2);
      if (n2) candNormSet.add(n2);
      if (s2) candStrippedSet.add(s2);
    }
  }
  for (const sa of sourceArtists) {
    const saAliases = expand(sa, dynamicAliases);
    for (const a1 of saAliases) {
      const n1 = normalizeComparable(a1);
      const s1 = stripBenignArtistDecorations(a1);
      if ((n1 && candNormSet.has(n1)) || (s1 && candStrippedSet.has(s1))) {
        return { isKnockoff: false };
      }
    }
  }

  for (const sa of sourceArtists) {
    for (const ca of candArtists) {
      const check = detectCjkTokenKnockoff(sa, ca);
      if (check.isKnockoff) return check;
    }
  }
  return { isKnockoff: false };
}

export function artistSimilarity(
  sourceArtists: string[],
  candArtists: string[],
  dynamicAliases: string[] = [],
  customAliasLookup?: Map<string, Set<string>>,
): number {
  if (sourceArtists.length === 0 || candArtists.length === 0) return 0.3;
  let best = 0;

  const expandWithLookup = (artist: string, extra: string[] = []): string[] => {
    const base = getArtistAliases(artist, extra);
    if (!customAliasLookup || customAliasLookup.size === 0) return base;
    const set = new Set<string>(base);
    for (const item of base) {
      const norm = normalizeComparable(item);
      if (!norm) continue;
      const customGroup = customAliasLookup.get(norm);
      if (customGroup) {
        for (const alias of customGroup) set.add(alias);
      }
    }
    return [...set];
  };

  const preExpandedCand: Array<{
    raw: string;
    hasCjk: boolean;
    compactLen: number;
  }> = [];
  const candNormSet = new Set<string>();
  const candStrippedSet = new Set<string>();
  for (const ca of candArtists) {
    for (const a2 of expandWithLookup(ca)) {
      const n2 = normalizeComparable(a2);
      const s2 = stripBenignArtistDecorations(a2);
      if (n2) candNormSet.add(n2);
      if (s2) candStrippedSet.add(s2);
      const hasCjk = hasCjkChars(s2);
      preExpandedCand.push({
        raw: a2,
        hasCjk,
        compactLen: hasCjk ? s2.replace(/\s+/g, '').length : 0,
      });
    }
  }

  for (const sa of sourceArtists) {
    const saAliases = expandWithLookup(sa, dynamicAliases);
    for (const a1 of saAliases) {
      const n1 = normalizeComparable(a1);
      const s1 = stripBenignArtistDecorations(a1);
      if ((n1 && candNormSet.has(n1)) || (s1 && candStrippedSet.has(s1))) {
        return 1.0;
      }
      const s1HasCjk = hasCjkChars(s1);
      const c1Len = s1HasCjk ? s1.replace(/\s+/g, '').length : 0;

      for (const c of preExpandedCand) {
        // Strict CJK artist comparison: NEVER let substring/1-char overlap inflate knockoffs
        // (e.g. 王菲 vs 王菲菲, 林俊杰 vs 小林俊杰, 姜姜 vs 蒋蒋, 毛不易 vs 毛不二).
        if (s1HasCjk && c.hasCjk) {
          const knockoff = detectCjkTokenKnockoff(a1, c.raw);
          if (knockoff.isKnockoff) {
            best = Math.max(best, 0.08);
            continue;
          }
          if (Math.max(c1Len, c.compactLen) <= 5) {
            // Distinct short Chinese artist names are almost always different people
            best = Math.max(best, 0.12);
            continue;
          }
        }

        const sim = stringSimilarity(a1, c.raw);
        if (sim > best) best = sim;
      }
    }
  }
  return best;
}

export function albumSimilarity(source: CanonicalTrack, candidate: CanonicalTrack): number {
  const sa = source.album?.trim() ?? '';
  const ca = candidate.album?.trim() ?? '';
  if (!sa || !ca) return 0;
  const na = normalizeComparable(sa);
  const nb = normalizeComparable(ca);
  if (na.length < 2 || nb.length < 2) return 0;
  if (na === nb) return 1;
  return stringSimilarity(na, nb);
}

function parseReleaseYear(dateStr?: string): number | null {
  if (!dateStr) return null;
  const m = /(\d{4})/.exec(dateStr);
  if (!m?.[1]) return null;
  const y = Number.parseInt(m[1], 10);
  return y >= 1900 && y <= 2100 ? y : null;
}

function durationSimilarity(
  sourceMs: number | undefined,
  candMs: number | undefined,
  relaxedForCrossVersion: boolean,
): number {
  if (!sourceMs || !candMs) return 0.7;
  const diffSec = Math.abs(sourceMs - candMs) / 1000;
  if (relaxedForCrossVersion) {
    if (diffSec <= 45) return 0.95;
    if (diffSec <= 120) return 0.75;
    return 0.35;
  }
  if (diffSec <= 4) return 1.0;
  if (diffSec <= 10) return 0.88;
  if (diffSec <= 25) return 0.6;
  return 0.2;
}

function versionPreferenceScore(
  desired: TrackVersionType | 'ANY',
  actual: TrackVersionType,
  effectivePriorities?: VersionPriorityType[],
): number {
  if (effectivePriorities && effectivePriorities.length > 0) {
    const idx = effectivePriorities.indexOf(actual as VersionPriorityType);
    if (idx === 0) return 1.0;
    if (idx === 1) return 0.62;
    if (idx === 2) return 0.48;
    if (idx >= 3) return 0.36;
    if (actual === 'UNKNOWN') return 0.5;
    return 0.15;
  }
  if (desired === 'ANY') return 0.85;
  if (actual === desired) return 1.0;
  if (desired === 'STUDIO' && actual === 'ACOUSTIC') return 0.55;
  if (actual === 'STUDIO' || actual === 'LIVE') return 0.4;
  return 0.1;
}

import type { PrematchEnrichment } from './prematch.js';

export type ArtistAliasResolver = (
  artistName: string,
  sampleTitle: string,
) => Promise<string[]>;

export type PrematchEnricher = (params: {
  sourceTrack: CanonicalTrack;
  desiredVersion: TrackVersionType | 'ANY';
  extraAliases?: string[];
}) => Promise<PrematchEnrichment>;

export type CachedIsrcLookup = (isrc: string) => CanonicalTrack | null;

export interface TrackMatchOutcome {
  sourceTrack: CanonicalTrack;
  sourceVersion: TrackVersionType;
  desiredVersion: TrackVersionType | 'ANY';
  status: MappingStatus;
  selectedCandidate: MatchCandidate | null;
  candidates: MatchCandidate[];
  reason: string;
  /** True when target platform search returned 0 raw candidates (distinguishes silent empty-result WAF from low-score/filtered candidates). */
  zeroRawCandidates?: boolean;
}

export function scoreCandidates(params: {
  rawCandidates: CanonicalTrack[];
  sourceTrack: CanonicalTrack;
  desiredVersion: TrackVersionType | 'ANY';
  effectivePriorities?: VersionPriorityType[];
  needsCrossVersion: boolean;
  usedIsrcExactHit: boolean;
  dynamicAliases: string[];
  customAliasLookup?: Map<string, Set<string>>;
  blockedArtists?: Set<string> | null;
  llmEnabled: boolean;
  videoOptions?: VideoMatchOptions | null;
  videoRejectionReasons?: string[];
  includeUnavailable?: boolean;
}): MatchCandidate[] {
  const {
    rawCandidates,
    sourceTrack,
    desiredVersion,
    effectivePriorities,
    needsCrossVersion,
    usedIsrcExactHit,
    dynamicAliases,
    customAliasLookup,
    blockedArtists,
    llmEnabled,
    videoOptions,
    videoRejectionReasons,
    includeUnavailable = false,
  } = params;

  const expandedSourceAliases = Array.from(
    new Set(sourceTrack.artists.flatMap((a) => getArtistAliases(a, dynamicAliases))),
  );
  const normalizedSourceAliasesForTitle = expandedSourceAliases
    .map(normalizeComparable)
    .filter((na) => na.length >= 2);
  const sourceVersionType = classifyTrackByRules(sourceTrack).versionType;
  const sourceIsInstrumental = sourceVersionType === 'INSTRUMENTAL';
  const sourceIsrcUpper = sourceTrack.isrc?.toUpperCase() ?? '';
  const srcCleanTitle = cleanTrackTitle(sourceTrack.title);
  const srcCleanHasCjk = hasCjkChars(srcCleanTitle);
  const srcYear = parseReleaseYear(sourceTrack.releaseDate);
  const sourceHasKnownEnglishAlias = sourceTrack.artists.some((a) =>
    Boolean(getEnglishArtistAlias(a)),
  );
  const extractMeaningfulLatin = (raw: string): string =>
    raw
      .normalize('NFKC')
      .toLowerCase()
      .replace(
        /\b(?:live|feat|ft|remix|dj|ost|ver|version|explicit|clean|edit|mix|acoustic|unplugged|remaster|remastered|single|album|instrumental|karaoke|studio|from|the)\b/gi,
        ' ',
      )
      .match(/[a-z]{3,}/g)
      ?.join(' ') ?? '';
  const srcLatin = extractMeaningfulLatin(sourceTrack.title);

  const scored: Array<{
    candidate: MatchCandidate;
    isUnavailable: boolean;
    preferredRank: number | null;
    contentPriorityRank: number | null;
    isArtistOwnChannel: boolean;
    isOfficialOriginal: boolean;
    rawTotal: number;
    viewCount: number;
  }> = [];
  for (const cand of rawCandidates) {
    if (cand.availability === 'UNAVAILABLE' && !includeUnavailable) {
      continue;
    }
    const blockedArtistHit = findBlockedCoverArtist(
      [...cand.artists, ...(cand.channelName ? [cand.channelName] : [])],
      blockedArtists,
    );
    if (blockedArtistHit) {
      continue;
    }
    const candIsVideo = isVideoPlatform(cand.platform);
    const videoEval = candIsVideo
      ? evaluateVideoCandidate(sourceTrack, cand, videoOptions, expandedSourceAliases)
      : null;
    if (
      videoEval?.rejectedByStrictCreators ||
      videoEval?.rejectedByBlockedCreator ||
      videoEval?.rejectedByDurationMismatch
    ) {
      if (videoRejectionReasons && videoEval.reasons[0]) {
        videoRejectionReasons.push(videoEval.reasons[0]);
      }
      continue;
    }

    const cleanedVideoCand = candIsVideo
      ? cleanVideoTrackForMusicSync(cand, {
          isKnownArtist: (n) => isKnownArtistName(n, customAliasLookup),
          pairedTitle: sourceTrack.title,
          pairedArtists: sourceTrack.artists,
        })
      : null;
    const rawCls = classifyTrackByRules(cand);
    const cls =
      candIsVideo && videoEval?.inferredLive && rawCls.versionType === 'STUDIO'
        ? {
            ...rawCls,
            versionType: 'LIVE' as const,
            reason: '视频标题/标签命中现场演出特征',
          }
        : rawCls;
    const isrcMatched =
      usedIsrcExactHit &&
      Boolean(sourceIsrcUpper) &&
      Boolean(cand.isrc) &&
      cand.isrc!.toUpperCase() === sourceIsrcUpper;
    const isHardInstrumentalConflict =
      cls.versionType === 'INSTRUMENTAL' && !sourceIsInstrumental;
    if (
      isHardInstrumentalConflict ||
      (!isrcMatched && isUnwantedSpamCandidate(sourceTrack, cand, cls.versionType))
    ) {
      continue;
    }

    let sTitle = isrcMatched ? 1.0 : titleSimilarity(sourceTrack, cand);
    let cleanedVideoTitleSim: number | undefined;
    if (!isrcMatched && cleanedVideoCand) {
      cleanedVideoTitleSim = titleSimilarity(sourceTrack, cleanedVideoCand);
      sTitle = Math.max(sTitle, cleanedVideoTitleSim);
    }

    let sArtist = artistSimilarity(
      sourceTrack.artists,
      cand.artists,
      dynamicAliases,
      customAliasLookup,
    );
    if (candIsVideo && cleanedVideoCand) {
      sArtist = Math.max(
        sArtist,
        artistSimilarity(
          sourceTrack.artists,
          cleanedVideoCand.artists,
          dynamicAliases,
          customAliasLookup,
        ),
      );
      if (sArtist < 0.85) {
        const normCandTitle = normalizeComparable(cand.title);
        const artistFoundInTitle = normalizedSourceAliasesForTitle.some((normAlias) =>
          normCandTitle.includes(normAlias),
        );
        if (artistFoundInTitle) {
          sArtist = Math.max(sArtist, 0.94);
        }
      }
    }

    const sDur = durationSimilarity(
      sourceTrack.durationMs,
      cand.durationMs,
      needsCrossVersion || candIsVideo,
    );
    const sVer = versionPreferenceScore(desiredVersion, cls.versionType, effectivePriorities);

    const knockoffCheck =
      !isrcMatched && !candIsVideo
        ? detectArtistKnockoffPair(
            sourceTrack.artists,
            cand.artists,
            dynamicAliases,
            customAliasLookup,
          )
        : { isKnockoff: false };

    // Detect completely different song titles:
    // 1) Same script with <30% title similarity (e.g. 说谎 vs 全世界谁倾听你, Staring At You vs Love and War)
    // 2) Cross-script with <15% title similarity AND >25s duration drift (e.g. 动力火车 "我很好骗" 5:13 vs
    //    homonymous Western band POWER STATION "Friend Zone Blues" 7:12 +119s).
    // Genuine cross-script translations (e.g. 晴天 vs Sunny Day) have matching duration and are NOT flagged.
    const candCleanTitle = cleanTrackTitle(
      candIsVideo && cleanedVideoCand ? cleanedVideoCand.title : cand.title,
    );
    const sameScriptTitles = srcCleanHasCjk === hasCjkChars(candCleanTitle);
    const durDiffSec =
      sourceTrack.durationMs && cand.durationMs
        ? Math.abs(sourceTrack.durationMs - cand.durationMs) / 1000
        : null;
    const crossScriptDurationMismatch =
      !sameScriptTitles &&
      !candIsVideo &&
      !needsCrossVersion &&
      sTitle < 0.15 &&
      durDiffSec !== null &&
      durDiffSec > 25;
    const titleMutuallyExclusive =
      !isrcMatched &&
      (areTitlesMutuallyExclusive(
        sourceTrack,
        candIsVideo && cleanedVideoCand ? cleanedVideoCand : cand,
        candIsVideo && cleanedVideoCand ? cleanedVideoTitleSim : sTitle,
      ) ||
        crossScriptDurationMismatch);

    // Album & release year cross-verification bonus (helps cross-script titles & studio editions clear threshold).
    // Do NOT grant album/year bonus when the song title itself is a different track on the same album
    // (e.g. "Staring At You" vs "Love and War" on the same album) or on a non-preferred cross-version match.
    const sAlbum = albumSimilarity(sourceTrack, cand);
    const candYear = parseReleaseYear(cand.releaseDate);
    const yearClose = srcYear !== null && candYear !== null && Math.abs(srcYear - candYear) <= 1;
    const allowAlbumYearBonus =
      !titleMutuallyExclusive &&
      (!needsCrossVersion || desiredVersion === 'ANY' || cls.versionType === desiredVersion);
    const metadataBonus = !allowAlbumYearBonus
      ? 0
      : !knockoffCheck.isKnockoff && sArtist >= 0.35 && sAlbum >= 0.85
        ? 0.07 + (yearClose ? 0.02 : 0)
        : !knockoffCheck.isKnockoff && sArtist >= 0.8 && yearClose && sTitle >= 0.85
          ? 0.02
          : 0;

    // If one side's artist is CJK and the other is Latin (e.g. 陈势安 vs Andrew Tan, 万芳 vs Wanfang)
    // while title matches strongly and LLM is enabled, soften the raw string artist penalty so the
    // candidate reaches the LLM reranker!
    // However, if the CJK source artist ALREADY has a known English alias (e.g. 林宥嘉 -> Yoga Lin)
    // and the Latin candidate still scores < 0.35 (e.g. "WilB da water"), it is a different artist, not an alias.
    const crossScriptArtistSuspected =
      llmEnabled &&
      sTitle >= 0.72 &&
      sArtist < 0.35 &&
      !sourceHasKnownEnglishAlias &&
      isCrossScriptArtistPair(sourceTrack.artists, cand.artists);

    // If same artist + matching duration but title is in a different script (e.g. 中文歌名 vs English translation like 晴天 vs Sunny Day),
    // keep it competitive so it enters Top-5 and gets accurately judged by the local/cloud LLM!
    // Never fire when BOTH raw titles already carry meaningful Latin words (e.g. "Superstar" vs "9420(英文版Love u so much)",
    // "断了/Broken" vs "All Tied Up In You", "不可阻挡 (Burn It All Down)" vs "FIRESTARTER") and still have <25% similarity.
    const candLatin = srcLatin ? extractMeaningfulLatin(cand.title) : '';
    const bothHaveDisjointLatinTitles =
      Boolean(srcLatin && candLatin) && stringSimilarity(srcLatin, candLatin) < 0.25;

    const crossScriptTitleSuspected =
      llmEnabled &&
      sArtist >= 0.8 &&
      sDur >= 0.85 &&
      sTitle < 0.4 &&
      !sameScriptTitles &&
      !bothHaveDisjointLatinTitles;

    const artistPenalty = !isrcMatched
      ? knockoffCheck.isKnockoff
        ? 0.45
        : sArtist < 0.35
          ? crossScriptArtistSuspected
            ? 0.08
            : 0.35
          : 0
      : 0;

    const missingDuetArtists =
      !isrcMatched && !candIsVideo && !titleMutuallyExclusive
        ? findMissingDuetArtists(sourceTrack, cand, dynamicAliases, customAliasLookup)
        : [];
    const duetPenalty = missingDuetArtists.length > 0 && sArtist >= 0.7 ? 0.1 : 0;

    const effectiveTitleScore = crossScriptTitleSuspected ? 0.65 : sTitle;
    const titlePenalty = titleMutuallyExclusive ? 0.35 : 0;
    const baseScore =
      0.35 * effectiveTitleScore +
      0.3 * sArtist +
      0.15 * sDur +
      0.2 * sVer +
      metadataBonus -
      artistPenalty -
      titlePenalty -
      duetPenalty;
    // IMPORTANT: Cap crossScriptTitleSuspected at 0.68 (< highConfidenceThreshold 0.72 and < LLM skip threshold 0.85)
    // so suspected cross-script translations ALWAYS go through LLM verification and NEVER silently auto-sync on duration coincidence!
    const rawTotal = titleMutuallyExclusive
      ? Math.min(baseScore + (videoEval?.delta ?? 0), 0.32)
      : crossScriptTitleSuspected
        ? Math.min(baseScore + (videoEval?.delta ?? 0), 0.68)
        : baseScore + (videoEval?.delta ?? 0);
    const totalScore = Math.max(0, Math.min(1, rawTotal));

    const reasonParts: string[] = [];
    if (isrcMatched) {
      reasonParts.push('ISRC 精确命中');
    } else if (knockoffCheck.isKnockoff && knockoffCheck.reason) {
      reasonParts.push(knockoffCheck.reason);
    } else if (titleMutuallyExclusive) {
      reasonParts.push(
        sArtist >= 0.7
          ? `同歌手不同曲目（标题 ${(sTitle * 100).toFixed(0)}% / 歌手 ${(sArtist * 100).toFixed(0)}%）`
          : `歌名不符（标题 ${(sTitle * 100).toFixed(0)}% / 歌手 ${(sArtist * 100).toFixed(0)}%）`,
      );
    } else if (crossScriptTitleSuspected) {
      reasonParts.push(`疑似中英译名（歌手 ${(sArtist * 100).toFixed(0)}% / 时长吻合）`);
    } else if (crossScriptArtistSuspected) {
      reasonParts.push(`标题 ${(sTitle * 100).toFixed(0)}% / 疑似中英艺名差异`);
    } else {
      reasonParts.push(`标题 ${(sTitle * 100).toFixed(0)}% / 歌手 ${(sArtist * 100).toFixed(0)}%`);
    }
    if (sAlbum >= 0.85 && !knockoffCheck.isKnockoff && !titleMutuallyExclusive) {
      reasonParts.push('专辑吻合');
    }
    if (missingDuetArtists.length > 0 && sArtist >= 0.7) {
      reasonParts.push(`合唱缺主唱(${missingDuetArtists.join(' / ')})`);
    }
    reasonParts.push(`版本判定=${cls.versionType}(${cls.reason})`);
    if (videoEval && videoEval.reasons.length > 0) {
      reasonParts.push(...videoEval.reasons);
    }

    scored.push({
      isUnavailable: cand.availability === 'UNAVAILABLE',
      preferredRank: videoEval?.preferredRank ?? null,
      contentPriorityRank: videoEval?.contentPriorityRank ?? null,
      isArtistOwnChannel: Boolean(videoEval?.isArtistOwnChannel),
      isOfficialOriginal: Boolean(videoEval?.isOfficialOriginal),
      rawTotal,
      viewCount: cand.videoViewCount ?? 0,
      candidate: {
        track: {
          ...cand,
          versionType: cls.versionType,
          versionConfidence: cls.confidence,
          classifierSource: cls.source,
        },
        score: Number(totalScore.toFixed(3)),
        versionType: cls.versionType,
        classifierSource: cls.source,
        reason: reasonParts.join(' · '),
      },
    });
  }

  const qualifyingPlayableThreshold = usedIsrcExactHit ? 0.65 : 0.72;
  const availabilityTier = (entry: (typeof scored)[number]): number =>
    !entry.isUnavailable &&
    entry.candidate.score >= qualifyingPlayableThreshold &&
    (desiredVersion === 'ANY' || entry.candidate.versionType === desiredVersion)
      ? 0
      : 1;
  scored.sort((a, b) => {
    // When includeUnavailable is enabled, strictly prefer qualifying playable candidates
    // via a per-element tier so the comparator stays strictly transitive.
    if (includeUnavailable) {
      const tierDiff = availabilityTier(a) - availabilityTier(b);
      if (tierDiff !== 0) return tierDiff;
    }
    const scoreDiff = b.candidate.score - a.candidate.score;
    if (Math.abs(scoreDiff) > 0.015) return scoreDiff;
    if (a.isUnavailable !== b.isUnavailable) {
      return a.isUnavailable ? 1 : -1;
    }
    // Break near-ties (e.g. multiple 100%-clamped high-confidence candidates) by explicit creator rank,
    // official original authority, coexisting content priority rank, artist's own channel,
    // uncapped raw score, and view count.
    if (a.preferredRank !== null || b.preferredRank !== null) {
      const rankA = a.preferredRank ?? Number.POSITIVE_INFINITY;
      const rankB = b.preferredRank ?? Number.POSITIVE_INFINITY;
      if (rankA !== rankB) return rankA - rankB;
    }
    if (a.isOfficialOriginal !== b.isOfficialOriginal) {
      return Number(b.isOfficialOriginal) - Number(a.isOfficialOriginal);
    }
    if (a.contentPriorityRank !== null || b.contentPriorityRank !== null) {
      const pA = a.contentPriorityRank ?? Number.POSITIVE_INFINITY;
      const pB = b.contentPriorityRank ?? Number.POSITIVE_INFINITY;
      if (pA !== pB) return pA - pB;
    }
    if (a.isArtistOwnChannel !== b.isArtistOwnChannel) {
      return Number(b.isArtistOwnChannel) - Number(a.isArtistOwnChannel);
    }
    const rawDiff = b.rawTotal - a.rawTotal;
    if (Math.abs(rawDiff) > 0.005) return rawDiff;
    return b.viewCount - a.viewCount;
  });
  return scored.map((entry) => entry.candidate);
}

/**
 * Deterministic pre-sync mapping sanity guard (mirrors library-audit mismatch detection):
 * Prevents wrong-artist covers, LLM hallucinations, and severe duration drifts from being
 * auto-synced into target playlists, routing them to NEEDS_REVIEW instead.
 */
export function evaluatePreSyncSanityGuard(params: {
  sourceTrack: CanonicalTrack;
  sourceVersion: TrackVersionType;
  candidate: MatchCandidate;
  isrcMatched: boolean;
  dynamicAliases: string[];
  customAliasLookup?: Map<string, Set<string>>;
  blockedArtists?: Set<string> | null;
  targetIsVideo: boolean;
}): string | null {
  const {
    sourceTrack,
    sourceVersion,
    candidate,
    isrcMatched,
    dynamicAliases,
    customAliasLookup,
    blockedArtists,
    targetIsVideo,
  } = params;

  const targetTrack = candidate.track;
  const blockedHit = findBlockedCoverArtist(
    [...targetTrack.artists, ...(targetTrack.channelName ? [targetTrack.channelName] : [])],
    blockedArtists,
  );
  if (blockedHit) {
    return `防偏差拦截：命中已拉黑的山寨/翻唱歌手「${blockedHit}」`;
  }

  if (isrcMatched) return null;
  const cleanedTarget = targetIsVideo
    ? cleanVideoTrackForMusicSync(targetTrack, {
        isKnownArtist: (n) => isKnownArtistName(n, customAliasLookup),
        pairedTitle: sourceTrack.title,
        pairedArtists: sourceTrack.artists,
      })
    : targetTrack;
  const artSim = Math.max(
    artistSimilarity(sourceTrack.artists, targetTrack.artists, dynamicAliases, customAliasLookup),
    targetIsVideo
      ? artistSimilarity(
          sourceTrack.artists,
          cleanedTarget.artists,
          dynamicAliases,
          customAliasLookup,
        )
      : 0,
  );

  // On video platforms only, exempt when original artist appears in video title (e.g. label channel uploads)
  const videoArtistInTitle =
    targetIsVideo &&
    sourceTrack.artists.some((sa) => {
      const normTitle = normalizeComparable(targetTrack.title);
      return getArtistAliases(sa, dynamicAliases).some((alias) => {
        const na = normalizeComparable(alias);
        return na.length >= 2 && normTitle.includes(na);
      });
    });

  const titleSim = Math.max(
    titleSimilarity(sourceTrack, targetTrack),
    targetIsVideo ? titleSimilarity(sourceTrack, cleanedTarget) : 0,
  );
  const titleStrongMatch = titleSim >= 0.88;
  const durationTightMatch = Boolean(
    sourceTrack.durationMs &&
      targetTrack.durationMs &&
      Math.abs(sourceTrack.durationMs - targetTrack.durationMs) <= 4500,
  );
  const srcAlbumNorm = sourceTrack.album ? normalizeComparable(sourceTrack.album) : '';
  const tgtAlbumNorm = targetTrack.album ? normalizeComparable(targetTrack.album) : '';
  const albumStrongMatch = Boolean(
    srcAlbumNorm.length >= 2 &&
      tgtAlbumNorm.length >= 2 &&
      (srcAlbumNorm === tgtAlbumNorm || stringSimilarity(srcAlbumNorm, tgtAlbumNorm) >= 0.85),
  );
  const crossScriptSameRecording =
    isCrossScriptArtistPair(sourceTrack.artists, cleanedTarget.artists) &&
    titleStrongMatch &&
    (durationTightMatch || albumStrongMatch);

  // 0.5) Homophone / extra-or-missing-char knockoff artist guardrail (e.g. 姜姜 vs 蒋蒋, 王菲 vs 王菲菲)
  const knockoff = detectArtistKnockoffPair(
    sourceTrack.artists,
    cleanedTarget.artists,
    dynamicAliases,
    customAliasLookup,
  );
  if (knockoff.isKnockoff && !videoArtistInTitle && !(albumStrongMatch && durationTightMatch)) {
    return `防偏差拦截：${knockoff.reason ?? '疑似同音/增减字山寨翻唱歌手'}，已转入待审核`;
  }

  // 1) Artist mismatch guardrail (blocks wrong-artist covers & LLM hallucinations while allowing cross-script stage names;
  // threshold 0.55 prevents shared-surname alias collisions like "Yan Wen Chen" vs "Eason Chan" [0.375] from bypassing the gate)
  if (
    sourceTrack.artists.length > 0 &&
    cleanedTarget.artists.length > 0 &&
    artSim < 0.55 &&
    !videoArtistInTitle &&
    !crossScriptSameRecording
  ) {
    return `防偏差拦截：歌手不一致（源曲：${sourceTrack.artists.join(' / ')}，候选：${targetTrack.artists.join(' / ')}），已转入待审核`;
  }

  // 1.2) Mutually exclusive song title guardrail (second line of defense against LLM hallucinations like 黑街 -> 黑洞)
  if (!targetIsVideo && areTitlesMutuallyExclusive(sourceTrack, cleanedTarget)) {
    return `防偏差拦截：歌名明显不符（源曲：${sourceTrack.title}，候选：${targetTrack.title}），已转入待审核`;
  }

  // 1.5) Multi-artist duet/collaboration downgrade guard (e.g. 蔡依林 / 五月天 "玫瑰少年 (Live)" -> solo 五月天 Studio):
  // Same-lineup Live <-> Studio silently syncs by rank, but dropping a lead collaborator changes the recording fundamentally.
  if (!targetIsVideo && sourceTrack.artists.length >= 2) {
    const missingDuet = findMissingDuetArtists(
      sourceTrack,
      cleanedTarget,
      dynamicAliases,
      customAliasLookup,
    );
    if (missingDuet.length > 0) {
      return `防偏差拦截：合唱变独唱（缺失主唱：${missingDuet.join(' / ')}），已转入待审核`;
    }
  }

  // 2) Severe duration mismatch guardrail for music streaming platforms (video platforms already run stricter video-matcher guard)
  if (
    !targetIsVideo &&
    sourceTrack.durationMs &&
    targetTrack.durationMs &&
    sourceTrack.durationMs > 30_000 &&
    targetTrack.durationMs > 30_000
  ) {
    const diffSec = Math.round(Math.abs(targetTrack.durationMs - sourceTrack.durationMs) / 1000);
    const sameArtistStrong = artSim >= 0.75 || crossScriptSameRecording;
    const srcRuleVer = classifyTrackByRules(sourceTrack).versionType;
    const isCrossVersion =
      sourceVersion === 'LIVE' ||
      srcRuleVer === 'LIVE' ||
      candidate.versionType === 'LIVE' ||
      ((sourceVersion === 'REMIX' || srcRuleVer === 'REMIX') &&
        candidate.versionType === 'STUDIO');
    let maxAllowedSec = 35;
    if (isCrossVersion && sameArtistStrong && titleStrongMatch) {
      maxAllowedSec = 180;
    } else if (
      sameArtistStrong &&
      titleStrongMatch &&
      sourceVersion === candidate.versionType &&
      candidate.versionType === 'STUDIO'
    ) {
      maxAllowedSec = 95;
    } else if (candidate.versionType === 'LIVE') {
      maxAllowedSec = 90;
    }
    if (diffSec > maxAllowedSec) {
      return `防偏差拦截：时长与源曲偏差过大（相差 ${diffSec} 秒），已转入待审核`;
    }
  }

  return null;
}

export async function matchTrackAcrossPlatforms(params: {
  sourceTrack: CanonicalTrack;
  targetAdapter: MusicPlatformAdapter<PlatformCredentials>;
  targetAccount: AccountContext<PlatformCredentials>;
  policy: VersionPolicy;
  versionPriorities?: VersionPriorityType[] | null;
  strictVersionOnly?: boolean;
  aiSettings: AiSettings;
  prefetchedIsrcMap?: Map<string, CanonicalTrack[]>;
  resolveArtistAliases?: ArtistAliasResolver;
  customAliasLookup?: Map<string, Set<string>>;
  blockedArtists?: Set<string> | null;
  prematchEnricher?: PrematchEnricher;
  lookupCachedTargetByIsrc?: CachedIsrcLookup;
  quotaSaverMode?: boolean;
  videoOptions?: VideoMatchOptions | null;
  /** Allow candidates whose source platform marks them unavailable (e.g. NetEase grey tracks in a Liked playlist). */
  includeUnavailable?: boolean;
}): Promise<TrackMatchOutcome> {
  const {
    sourceTrack,
    targetAdapter,
    targetAccount,
    policy,
    versionPriorities = null,
    strictVersionOnly,
    aiSettings,
    prefetchedIsrcMap,
    resolveArtistAliases,
    customAliasLookup,
    blockedArtists = null,
    prematchEnricher,
    lookupCachedTargetByIsrc,
    quotaSaverMode = false,
    videoOptions = null,
    includeUnavailable = false,
  } = params;

  const sourceIsVideo = isVideoPlatform(sourceTrack.platform);
  const targetIsVideo = isVideoPlatform(targetAccount.platform);
  const matchingSourceTrack =
    sourceIsVideo && !targetIsVideo ? cleanVideoTrackForMusicSync(sourceTrack) : sourceTrack;

  const sourceCls = classifyTrackByRules(matchingSourceTrack);
  const resolvedPolicy = resolveVersionPolicy(policy, sourceCls.versionType);
  const versionPrefs = resolveRuleVersionPreferences({
    versionPolicy: policy,
    versionPriorities,
    strictVersionOnly,
  });
  const effectivePriorities: VersionPriorityType[] = (() => {
    const list = [...versionPrefs.priorities];
    if (
      versionPrefs.followSourceFirst &&
      sourceCls.versionType !== 'UNKNOWN' &&
      !list.includes(sourceCls.versionType as VersionPriorityType)
    ) {
      return [sourceCls.versionType as VersionPriorityType, ...list];
    }
    if (versionPrefs.followSourceFirst && sourceCls.versionType !== 'UNKNOWN') {
      return [
        sourceCls.versionType as VersionPriorityType,
        ...list.filter((v) => v !== sourceCls.versionType),
      ];
    }
    return list;
  })();

  const videoPriorities = targetIsVideo ? resolveVideoContentPriorities(videoOptions) : [];
  const desiredVersion: TrackVersionType | 'ANY' =
    targetIsVideo && videoOptions
      ? videoPriorities.length === 0
        ? 'ANY'
        : videoPriorities.includes('LIVE_PERFORMANCE') &&
            !videoPriorities.includes('STUDIO_AUDIO') &&
            !videoPriorities.includes('OFFICIAL_MV')
          ? 'LIVE'
          : !videoPriorities.includes('LIVE_PERFORMANCE')
            ? 'STUDIO'
            : 'ANY'
      : versionPriorities && versionPriorities.length > 0
        ? (effectivePriorities[0] ?? resolvedPolicy.desiredVersion)
        : resolvedPolicy.desiredVersion;
  const allowFallback =
    versionPriorities && versionPriorities.length > 0
      ? !versionPrefs.strictOnly || effectivePriorities.length > 1
      : resolvedPolicy.allowFallback;
  const needsCrossVersion =
    desiredVersion !== 'ANY' &&
    sourceCls.versionType !== 'UNKNOWN' &&
    desiredVersion !== sourceCls.versionType;
  const llmEnabled = aiSettings.mode !== 'disabled';
  const cleanTitle = cleanTrackTitle(matchingSourceTrack.title);
  const primaryArtist = matchingSourceTrack.artists[0] ?? '';
  const primaryQueryTitle =
    desiredVersion === 'LIVE' && needsCrossVersion ? `${cleanTitle} Live` : cleanTitle;

  const candidateMap = new Map<string, CanonicalTrack>();
  let usedIsrcExactHit = false;
  let dynamicAliases: string[] = [];
  let effectiveIsrc = matchingSourceTrack.isrc?.trim() || undefined;
  let fallbackPreviewUrl: string | undefined;

  // Stage 0 (Plan 2 Free Pre-Match): When targeting Spotify without a Web Search Token (or missing ISRC),
  // use free Deezer/iTunes lookup first to obtain exact ISRC + 30s preview + English artist hint with 0 Spotify quota!
  if (!targetIsVideo && prematchEnricher && (!effectiveIsrc || targetAccount.platform === 'spotify')) {
    const knownAlias = getEnglishArtistAlias(primaryArtist);
    const enriched = await prematchEnricher({
      sourceTrack: matchingSourceTrack,
      desiredVersion,
      extraAliases: knownAlias ? [knownAlias] : [],
    });
    if (!effectiveIsrc && enriched.isrc) {
      effectiveIsrc = enriched.isrc;
    }
    if (enriched.previewUrl) {
      fallbackPreviewUrl = enriched.previewUrl;
    }
    if (enriched.englishArtistHint) {
      dynamicAliases = [...new Set([...dynamicAliases, enriched.englishArtistHint])];
    }
  }

  // Stage 1A: Local SQLite ISRC Cache (0 API calls!) + Target ISRC fast path
  // When prematchEnricher found an ISRC specifically matched to desiredVersion, we CAN use ISRC even if source was a different version!
  const allowIsrcLookup =
    !targetIsVideo &&
    Boolean(effectiveIsrc) &&
    (!needsCrossVersion || Boolean(prematchEnricher && !matchingSourceTrack.isrc));

  if (allowIsrcLookup && effectiveIsrc) {
    const isrcKey = effectiveIsrc.toUpperCase();
    const cachedHit = lookupCachedTargetByIsrc?.(isrcKey);
    if (cachedHit) {
      usedIsrcExactHit = true;
      candidateMap.set(cachedHit.trackId, cachedHit);
    } else if (targetAdapter.searchByIsrc) {
      const hasPrefetched = prefetchedIsrcMap?.has(isrcKey) ?? false;
      let isrcHits = hasPrefetched ? prefetchedIsrcMap!.get(isrcKey) : undefined;
      if (!hasPrefetched) {
        const map = await targetAdapter.searchByIsrc(targetAccount, [effectiveIsrc]);
        isrcHits = map.get(isrcKey);
      }
      if (isrcHits && isrcHits.length > 0) {
        usedIsrcExactHit = true;
        for (const hit of isrcHits) {
          candidateMap.set(hit.trackId, hit);
        }
      }
    }
  }

  // Stage 1B: Smart Quota-Saving Multi-Pass Retrieval
  const preferEnglishArtistFirst =
    (targetAccount.platform === 'spotify' ||
      (targetAccount.platform === 'apple_music' && targetAccount.storefront !== 'cn')) &&
    hasCjkChars(primaryArtist);
  const preferChineseArtistFirst =
    targetAccount.platform === 'qqmusic' ||
    targetAccount.platform === 'netease' ||
    targetAccount.platform === 'bilibili' ||
    (targetAccount.platform === 'apple_music' && targetAccount.storefront === 'cn');

  // Verify whether ISRC lookup ALREADY yielded a candidate matching desiredVersion (and not mutually exclusive/spam).
  // Record labels occasionally reuse a studio ISRC on a Live compilation album (e.g. "Song - Live" on a TV concert album).
  // When ISRC only returns a version-mismatched track, we MUST still run Stage 1B text search to find the real desired version!
  const isrcSatisfiesDesiredVersion =
    candidateMap.size > 0 &&
    [...candidateMap.values()].some((cand) => {
      if (cand.availability === 'UNAVAILABLE') return false;
      if (areTitlesMutuallyExclusive(matchingSourceTrack, cand)) return false;
      const cls = classifyTrackByRules(cand);
      if (isUnwantedSpamCandidate(matchingSourceTrack, cand, cls.versionType)) return false;
      return desiredVersion === 'ANY' || cls.versionType === desiredVersion;
    });

  if (!isrcSatisfiesDesiredVersion || needsCrossVersion) {
    const knownEnglishAlias = getEnglishArtistAlias(primaryArtist, dynamicAliases);
    const knownChineseAlias = getChineseArtistAlias(primaryArtist);

    // Pass 1: Use best localized artist script (including free Deezer/iTunes English artist hint!) for the target platform.
    // For multi-artist duets/collaborations (e.g. 蔡依林 / 五月天), include up to 2 distinct localized artists in Pass 1
    // so target search retrieves the actual duet version first when available.
    const localizeSearchArtist = (rawArtist: string, extraDyn: string[] = []): string => {
      const en = getEnglishArtistAlias(rawArtist, extraDyn);
      const zh = getChineseArtistAlias(rawArtist);
      if (preferEnglishArtistFirst && en) return en;
      if (preferChineseArtistFirst) return zh || toSimplifiedChinese(rawArtist);
      return rawArtist;
    };
    const pass1Artist = localizeSearchArtist(primaryArtist, dynamicAliases);
    const pass1Artists: string[] = [];
    if (!targetIsVideo && matchingSourceTrack.artists.length >= 2) {
      for (const a of matchingSourceTrack.artists.slice(0, 2)) {
        const loc = localizeSearchArtist(a, a === primaryArtist ? dynamicAliases : []);
        if (loc && !pass1Artists.includes(loc)) pass1Artists.push(loc);
      }
    } else if (pass1Artist) {
      pass1Artists.push(pass1Artist);
    }
    const pass1Title =
      preferChineseArtistFirst && !/[\u3040-\u30ff\uac00-\ud7af]/.test(primaryQueryTitle)
        ? toSimplifiedChinese(primaryQueryTitle)
        : primaryQueryTitle;
    let textSearchCalls = 0;
    const firstPass = await targetAdapter.searchTracks(targetAccount, {
      title: pass1Title,
      artists: pass1Artists.length > 0 ? pass1Artists : matchingSourceTrack.artists,
      limit: 10,
      videoOptions: videoOptions ?? undefined,
    });
    textSearchCalls++;
    for (const c of firstPass) candidateMap.set(c.trackId, c);

    // Check if Pass 1 ALREADY gave a high-confidence match - if so, SKIP Pass 2/3 to save quota!
    const pass1Scored = scoreCandidates({
      rawCandidates: [...candidateMap.values()],
      sourceTrack: matchingSourceTrack,
      desiredVersion,
      needsCrossVersion,
      usedIsrcExactHit,
      dynamicAliases,
      customAliasLookup,
      llmEnabled,
      videoOptions,
      includeUnavailable,
    });
    const pass1Threshold = quotaSaverMode ? 0.78 : 0.82;
    const pass1Strong =
      (targetIsVideo && candidateMap.size > 0) ||
      (pass1Scored[0] &&
        pass1Scored[0].track.availability !== 'UNAVAILABLE' &&
        pass1Scored[0].score >= pass1Threshold &&
        (desiredVersion === 'ANY' || pass1Scored[0].versionType === desiredVersion));

    if (!pass1Strong) {
      if (targetIsVideo) {
        // Video platforms (Bilibili / YouTube) have strict anti-scraping WAF limits.
        // When Pass 1 returned 0 candidates, avoid firing back-to-back alias + title-only queries
        // that multiply search traffic and worsen soft-blocks. Allow at most one title-only fallback
        // when Pass 1 included an artist filter.
        if (pass1Artist && cleanTitle.length >= 2) {
          const titleOnlyPass = await targetAdapter.searchTracks(targetAccount, {
            title: primaryQueryTitle,
            artists: [],
            rawQuery: primaryQueryTitle,
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          textSearchCalls++;
          for (const c of titleOnlyPass) candidateMap.set(c.trackId, c);
        }
      } else {
        // Pass 2: If artist has CJK and wasn't in our static alias table, ask LLM once (cached) for English stage name
        if (preferEnglishArtistFirst && !knownEnglishAlias && resolveArtistAliases) {
          dynamicAliases = await resolveArtistAliases(primaryArtist, cleanTitle);
        }

        const resolvedEnglishAlias = getEnglishArtistAlias(primaryArtist, dynamicAliases);
        const altLocalizedTitle =
          Object.values(matchingSourceTrack.localizedTitles ?? {}).find(
            (t) => normalizeComparable(t) !== normalizeComparable(cleanTitle),
          ) ??
          extractTitleVariants(matchingSourceTrack.title).find(
            (v) =>
              v !== matchingSourceTrack.title.trim() &&
              normalizeComparable(v) !== normalizeComparable(cleanTitle) &&
              v.length >= 2,
          );

        if (resolvedEnglishAlias && resolvedEnglishAlias !== pass1Artist) {
          const aliasPass = await targetAdapter.searchTracks(targetAccount, {
            title: primaryQueryTitle,
            artists: [resolvedEnglishAlias],
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          textSearchCalls++;
          for (const c of aliasPass) candidateMap.set(c.trackId, c);
        } else if (pass1Artists.length >= 2 && pass1Artist) {
          // If 2-artist duet query didn't yield a strong full-lineup hit, fall back to primary artist query
          // so solo/alternate editions are still surfaced as candidates for human review.
          const primaryOnlyPass = await targetAdapter.searchTracks(targetAccount, {
            title: primaryQueryTitle,
            artists: [pass1Artist],
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          textSearchCalls++;
          for (const c of primaryOnlyPass) candidateMap.set(c.trackId, c);
        } else if (primaryArtist && pass1Artist !== primaryArtist) {
          // When Pass 1 used a translated alias (e.g. "Ronghao Li") and didn't find a strong desired-version hit,
          // retry with the original source artist script (e.g. "李荣浩"), which often recalls Mandopop studio editions on Spotify!
          const origArtistPass = await targetAdapter.searchTracks(targetAccount, {
            title: primaryQueryTitle,
            artists: [primaryArtist],
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          textSearchCalls++;
          for (const c of origArtistPass) candidateMap.set(c.trackId, c);
        } else if (altLocalizedTitle) {
          const locPass = await targetAdapter.searchTracks(targetAccount, {
            title: cleanTrackTitle(altLocalizedTitle),
            artists: pass1Artist ? [pass1Artist] : matchingSourceTrack.artists,
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          textSearchCalls++;
          for (const c of locPass) candidateMap.set(c.trackId, c);
        }

        // Pass 3 (Title-only recall fallback): catches cases like "天后 / 陈势安" when artist wasn't matched at all,
        // OR when ISRC only returned a Live version while desiredVersion is STUDIO.
        // In quotaSaverMode (official Spotify Dev Mode), skip Pass 3 if we already spent 2 text calls AND already have candidates!
        const afterPass2Scored = scoreCandidates({
          rawCandidates: [...candidateMap.values()],
          sourceTrack: matchingSourceTrack,
          desiredVersion,
          effectivePriorities: targetIsVideo ? undefined : effectivePriorities,
          needsCrossVersion,
          usedIsrcExactHit,
          dynamicAliases,
          customAliasLookup,
          blockedArtists,
          llmEnabled,
          videoOptions,
          includeUnavailable,
        });
        const afterPass2SatisfiesVersion = Boolean(
          afterPass2Scored[0] &&
            afterPass2Scored[0].track.availability !== 'UNAVAILABLE' &&
            afterPass2Scored[0].score >= 0.72 &&
            (desiredVersion === 'ANY' || afterPass2Scored[0].versionType === desiredVersion),
        );
        const quotaSaverSkipPass3 =
          quotaSaverMode && textSearchCalls >= 2 && candidateMap.size > 0;
        if (!afterPass2SatisfiesVersion && !quotaSaverSkipPass3 && cleanTitle.length >= 2) {
          const titleOnlyPass = await targetAdapter.searchTracks(targetAccount, {
            title: primaryQueryTitle,
            artists: [],
            rawQuery: primaryQueryTitle,
            limit: 10,
            videoOptions: videoOptions ?? undefined,
          });
          for (const c of titleOnlyPass) candidateMap.set(c.trackId, c);
        }
      }
    }
  }

  const rawCandidates = [...candidateMap.values()].map((c) =>
    !c.previewUrl && fallbackPreviewUrl ? { ...c, previewUrl: fallbackPreviewUrl } : c,
  );
  if (rawCandidates.length === 0) {
    return {
      sourceTrack,
      sourceVersion: sourceCls.versionType,
      desiredVersion,
      status: 'NOT_FOUND',
      selectedCandidate: null,
      candidates: [],
      reason: '目标平台未检索到相关曲目（可能因版权缺失或中英文艺名差异过大）',
      zeroRawCandidates: true,
    };
  }

  const effectiveSourceForScoring =
    effectiveIsrc && !matchingSourceTrack.isrc
      ? { ...matchingSourceTrack, isrc: effectiveIsrc }
      : matchingSourceTrack;

  // Stage 2: L1 Rule Classification + Scoring
  const videoRejectionReasons: string[] = [];
  const scored = scoreCandidates({
    rawCandidates,
    sourceTrack: effectiveSourceForScoring,
    desiredVersion,
    effectivePriorities: targetIsVideo ? undefined : effectivePriorities,
    needsCrossVersion,
    usedIsrcExactHit,
    dynamicAliases,
    customAliasLookup,
    blockedArtists,
    llmEnabled,
    videoOptions,
    videoRejectionReasons,
    includeUnavailable,
  });
  let topCandidates = scored.slice(0, 5);

  if (topCandidates.length === 0) {
    const reason =
      videoRejectionReasons.length > 0
        ? `未找到符合条件的视频，已过滤（${videoRejectionReasons[0]}）`
        : '目标平台候选结果均为伴奏/混音/翻唱，已过滤';
    return {
      sourceTrack,
      sourceVersion: sourceCls.versionType,
      desiredVersion,
      status: 'NOT_FOUND',
      selectedCandidate: null,
      candidates: [],
      reason,
    };
  }

  // Stage 2.5: Video resolution / audio-quality gate (skip low-res low-bitrate rips instead of force-matching)
  const effectiveMinQuality = videoOptions?.minQuality ?? 'HD_720P';
  if (isVideoPlatform(targetAccount.platform) && effectiveMinQuality !== 'ANY') {
    const qualified: MatchCandidate[] = [];
    const lowQualityRejections: string[] = [];
    let inspectedCount = 0;

    for (const cand of topCandidates) {
      let track = cand.track;
      const needsInspect =
        track.videoWidth === undefined &&
        track.videoHeight === undefined &&
        track.videoHasHd === undefined &&
        typeof targetAdapter.inspectVideoQuality === 'function';

      if (needsInspect && inspectedCount < 3) {
        inspectedCount += 1;
        const info = await targetAdapter.inspectVideoQuality!(targetAccount, track.trackId);
        if (info) {
          track = {
            ...track,
            ...(info.width ? { videoWidth: info.width } : {}),
            ...(info.height ? { videoHeight: info.height } : {}),
            ...(info.hasHd !== undefined ? { videoHasHd: info.hasHd } : {}),
            ...(info.partsCount ? { videoPartsCount: info.partsCount } : {}),
          };
        }
      }

      const gate = checkVideoQualityGate(track, effectiveMinQuality);
      if (!gate.passed) {
        if (gate.reason) lowQualityRejections.push(gate.reason);
        continue;
      }

      const enrichedReason =
        gate.resolutionLabel && !cand.reason.includes(gate.resolutionLabel)
          ? `${cand.reason} · ${gate.resolutionLabel}`
          : cand.reason;
      // Add a small resolution bonus when inspection reveals 1080p/4K (not already factored before inspection)
      let qualityDelta = 0;
      if (cand.track.videoHeight === undefined && track.videoHeight) {
        if (track.videoHeight >= 2100) qualityDelta = 0.04;
        else if (track.videoHeight >= 1000) qualityDelta = 0.02;
      }
      const adjustedScore = Number(Math.min(1, cand.score + qualityDelta).toFixed(3));
      qualified.push({
        ...cand,
        track,
        score: adjustedScore,
        reason: enrichedReason,
      });

      // Once we have a high-confidence 1080p+ winner (or 2 passing candidates), stop probing to save API calls
      if (
        (qualified.length >= 1 && adjustedScore >= 0.9 && (track.videoHeight ?? 0) >= 1000) ||
        qualified.length >= 2
      ) {
        break;
      }
    }

    if (qualified.length === 0 && lowQualityRejections.length > 0) {
      return {
        sourceTrack,
        sourceVersion: sourceCls.versionType,
        desiredVersion,
        status: 'NOT_FOUND',
        selectedCandidate: null,
        candidates: [],
        reason: `未找到满足画质/音质标准的视频，已跳过低清来源（${lowQualityRejections[0]}）`,
      };
    }
    if (qualified.length > 0) {
      qualified.sort((a, b) => b.score - a.score);
      topCandidates = qualified;
    }
  }

  // Stage 3: Optional L3 Pluggable LLM Reranking
  // Only invoke LLM when rule engine is genuinely uncertain or faces a cross-version (Live vs Studio) tie.
  // Never waste LLM calls or risk small-model hallucinations when top candidate is already a clear >= 0.86 match!
  const topCandidate = topCandidates[0]!;
  const runnerUp = topCandidates[1];
  const topScore = topCandidate.score;
  const topMeetsDesiredVersion =
    desiredVersion === 'ANY' || topCandidate.versionType === desiredVersion;
  const hasVersionTieWithRunnerUp = Boolean(
    runnerUp &&
      Math.abs(topScore - runnerUp.score) < 0.1 &&
      runnerUp.versionType !== topCandidate.versionType,
  );
  const shouldCallLlm =
    llmEnabled &&
    (!isrcSatisfiesDesiredVersion || needsCrossVersion) &&
    (topScore < 0.86 ||
      (needsCrossVersion && !topMeetsDesiredVersion) ||
      hasVersionTieWithRunnerUp);

  let effectiveSourceVersion = sourceCls.versionType;
  let llmPickedIndex: number | null = null;
  let llmConfidence: number | null = null;
  let llmReason: string | null = null;

  if (shouldCallLlm) {
    const llmResult = await rerankWithLlm({
      settings: aiSettings,
      sourceTrack,
      policy,
      desiredVersion,
      versionPriorities: targetIsVideo ? undefined : effectivePriorities,
      candidates: topCandidates.map((c) => c.track),
    });

    if (llmResult) {
      effectiveSourceVersion = llmResult.sourceVersion;
      llmPickedIndex = llmResult.selectedCandidateIndex;
      llmConfidence = llmResult.confidence;
      llmReason = llmResult.reason;

      for (const cv of llmResult.candidateVersions) {
        const target = topCandidates[cv.index];
        if (!target) continue;
        target.versionType = cv.versionType;
        target.classifierSource = 'LLM' as ClassifierSource;
        target.track.versionType = cv.versionType;
        target.track.classifierSource = 'LLM';
        if (cv.isCoverOrKaraoke) {
          target.score = Math.min(target.score, 0.2);
          target.reason = `AI 判定为翻唱/伴奏 · ${target.reason}`;
        }
      }
    }
  }

  // Stage 4: Final Selection & Fallback Decision
  let best: MatchCandidate | null = topCandidates[0]!;
  if (llmPickedIndex !== null) {
    if (llmPickedIndex === -1) {
      // Do NOT let a small LLM veto an already strong, version-matching deterministic rule hit!
      if (!(topScore >= 0.82 && topMeetsDesiredVersion)) {
        // When AI explicitly confirms NO candidate matches (covers/wrong songs) and rule score is not
        // high-confidence (< 0.72), classify as NOT_FOUND so it lands in the Unmatched archive
        // instead of flooding the human Review Queue!
        const routeAsNotFound = topScore < 0.72;
        return {
          sourceTrack,
          sourceVersion: effectiveSourceVersion,
          desiredVersion,
          status: routeAsNotFound ? 'NOT_FOUND' : 'NEEDS_REVIEW',
          selectedCandidate: null,
          candidates: topCandidates,
          reason: `AI 认为候选均不匹配：${llmReason ?? '疑似无版权或全为翻唱/非原版'}`,
        };
      }
    } else {
      const picked = topCandidates[llmPickedIndex];
      const topIsQualifyingPlayable =
        topCandidate.track.availability !== 'UNAVAILABLE' &&
        topMeetsDesiredVersion &&
        topScore >= (usedIsrcExactHit ? 0.65 : 0.72);
      if (picked && !(includeUnavailable && topIsQualifyingPlayable && picked.track.availability === 'UNAVAILABLE')) {
        const pickedIsIsrcMatched = Boolean(
          usedIsrcExactHit &&
            effectiveIsrc &&
            picked.track.isrc?.toUpperCase() === effectiveIsrc.toUpperCase(),
        );
        // Anti-hallucination guardrail #1: block LLM from matching two unrelated same-script song titles
        if (!pickedIsIsrcMatched && areTitlesMutuallyExclusive(sourceTrack, picked.track)) {
          return {
            sourceTrack,
            sourceVersion: effectiveSourceVersion,
            desiredVersion,
            status: 'NEEDS_REVIEW',
            selectedCandidate: null,
            candidates: topCandidates,
            reason: `AI 候选「${picked.track.title}」与源曲目「${sourceTrack.title}」歌名明显不同，已拦截防误匹配`,
          };
        }
        // Anti-hallucination guardrail #2: block LLM from overriding instrumental/cover/spam filtering
        if (
          !pickedIsIsrcMatched &&
          isUnwantedSpamCandidate(sourceTrack, picked.track, picked.versionType)
        ) {
          return {
            sourceTrack,
            sourceVersion: effectiveSourceVersion,
            desiredVersion,
            status: 'NEEDS_REVIEW',
            selectedCandidate: null,
            candidates: topCandidates,
            reason: `AI 候选「${picked.track.title}」为伴奏/翻唱/混音版本，已拦截防误匹配`,
          };
        }
        // Anti-hallucination guardrail #3: don't let verbatim prompt template echoes inflate low rule scores
        const isTemplateEcho =
          !llmReason?.trim() ||
          llmReason.trim() === '简短中文理由' ||
          llmReason.includes('用一句话写出真实匹配');
        const effectiveScore = isTemplateEcho
          ? picked.score
          : Math.max(picked.score, llmConfidence ?? picked.score);

        best = {
          ...picked,
          score: effectiveScore,
          classifierSource: 'LLM',
          reason: isTemplateEcho ? picked.reason : `AI 精选：${llmReason}`,
        };
      }
    }
  }

  const bestInAllowedPriorities =
    targetIsVideo ||
    desiredVersion === 'ANY' ||
    effectivePriorities.includes(best.versionType as VersionPriorityType);
  const meetsVersionPref = desiredVersion === 'ANY' || best.versionType === desiredVersion;
  const highConfidenceThreshold = usedIsrcExactHit ? 0.65 : 0.72;
  const bestIsIsrcMatched = Boolean(
    usedIsrcExactHit &&
      effectiveIsrc &&
      best.track.isrc?.toUpperCase() === effectiveIsrc.toUpperCase(),
  );

  if (best.score < 0.48) {
    return {
      sourceTrack,
      sourceVersion: effectiveSourceVersion,
      desiredVersion,
      status: 'NOT_FOUND',
      selectedCandidate: null,
      candidates: topCandidates,
      reason: `最高候选匹配度过低 (${(best.score * 100).toFixed(0)}%)，疑似无版权或译名差异过大`,
    };
  }

  // Final deterministic pre-sync sanity gate before auto-syncing (SYNCED / DEGRADED):
  // Intercepts wrong-artist covers, knockoff/homophone singers, LLM hallucinations, and severe duration drifts.
  const canFallbackVersion =
    !meetsVersionPref &&
    best.score >= 0.68 &&
    (versionPrefs.strictOnly ? bestInAllowedPriorities : allowFallback);
  const willAutoSync = (meetsVersionPref && best.score >= highConfidenceThreshold) || canFallbackVersion;
  if (willAutoSync) {
    const sanityBlockReason = evaluatePreSyncSanityGuard({
      sourceTrack: matchingSourceTrack,
      sourceVersion: effectiveSourceVersion,
      candidate: best,
      isrcMatched: bestIsIsrcMatched,
      dynamicAliases,
      customAliasLookup,
      blockedArtists,
      targetIsVideo,
    });
    if (sanityBlockReason) {
      return {
        sourceTrack,
        sourceVersion: effectiveSourceVersion,
        desiredVersion,
        status: 'NEEDS_REVIEW',
        selectedCandidate: null,
        candidates: topCandidates,
        reason: sanityBlockReason,
      };
    }
  }

  if (meetsVersionPref && best.score >= highConfidenceThreshold) {
    return {
      sourceTrack,
      sourceVersion: effectiveSourceVersion,
      desiredVersion,
      status: 'SYNCED',
      selectedCandidate: best,
      candidates: topCandidates,
      reason: best.reason,
    };
  }

  if (!meetsVersionPref) {
    if (canFallbackVersion) {
      return {
        sourceTrack,
        sourceVersion: effectiveSourceVersion,
        desiredVersion,
        status: 'DEGRADED',
        selectedCandidate: best,
        candidates: topCandidates,
        reason: `未找到 ${desiredVersion} 版本，已按顺位降级匹配为 ${best.versionType}（${best.reason}）`,
      };
    }
    return {
      sourceTrack,
      sourceVersion: effectiveSourceVersion,
      desiredVersion,
      status: 'NEEDS_REVIEW',
      selectedCandidate: best,
      candidates: topCandidates,
      reason: `严格模式要求 ${effectivePriorities.join(' / ') || desiredVersion}，但最佳候选为 ${best.versionType}（${best.reason}）`,
    };
  }

  return {
    sourceTrack,
    sourceVersion: effectiveSourceVersion,
    desiredVersion,
    status: 'NEEDS_REVIEW',
    selectedCandidate: best,
    candidates: topCandidates,
    reason: `匹配置信度中等 (${(best.score * 100).toFixed(0)}%)，建议人工确认（${best.reason}）`,
  };
}
