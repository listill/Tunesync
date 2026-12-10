import { normalizeComparable, toSimplifiedChinese } from './classifier/rules.js';

/**
 * Compact tone-free Mandarin pinyin table covering high-frequency CJK surnames,
 * artist stage-name characters, and common homophone knockoff pairs
 * (e.g. 姜/蒋, 奕/一, 伦/轮, 菲/霏, 悠/优, 紫/子, 谦/千, 浩/豪).
 */
const PINYIN_GROUPS: Array<[string, string]> = [
  ['a', '阿啊吖呀'],
  ['ai', '爱艾哀蔼'],
  ['an', '安岸暗按案'],
  ['ao', '傲奥澳'],
  ['ba', '八巴芭霸'],
  ['bai', '白百柏柏'],
  ['ban', '班半伴'],
  ['bao', '宝包保抱报'],
  ['bei', '北贝备倍背'],
  ['ben', '本奔笨'],
  ['bi', '毕必碧笔'],
  ['bian', '边变便'],
  ['biao', '标彪表'],
  ['bin', '宾滨彬斌'],
  ['bing', '冰兵秉饼'],
  ['bo', '波博柏伯帛勃'],
  ['bu', '不布步补'],
  ['cai', '蔡彩才财采'],
  ['can', '灿残参'],
  ['cang', '仓苍沧'],
  ['cao', '曹草操'],
  ['ce', '策册测'],
  ['cen', '岑'],
  ['cha', '茶查察'],
  ['chang', '常昌长场唱畅'],
  ['chao', '超朝潮吵'],
  ['chen', '陈晨尘辰沉臣'],
  ['cheng', '程成城澄承诚乘'],
  ['chi', '池迟驰赤持'],
  ['chong', '冲崇虫重'],
  ['chu', '楚初出储'],
  ['chuan', '川传船穿'],
  ['chun', '春纯淳唇'],
  ['ci', '词慈辞磁'],
  ['cong', '聪丛从葱'],
  ['cui', '崔翠脆'],
  ['da', '大达答'],
  ['dai', '戴代黛带待'],
  ['dan', '丹单淡旦弹'],
  ['dang', '当党档'],
  ['dao', '刀岛道倒稻'],
  ['de', '德得'],
  ['deng', '邓灯登等'],
  ['di', '迪笛弟帝地'],
  ['dian', '点电典殿'],
  ['ding', '丁鼎定顶'],
  ['dong', '董东冬懂动'],
  ['dou', '窦豆斗'],
  ['du', '杜都独度渡'],
  ['duan', '段端短断'],
  ['duo', '多朵朵'],
  ['en', '恩'],
  ['er', '儿尔二耳'],
  ['fa', '发法'],
  ['fan', '范凡帆繁樊反饭'],
  ['fang', '方芳访放房'],
  ['fei', '菲飞霏非绯斐肥'],
  ['fen', '芬分粉奋'],
  ['feng', '冯风枫峰锋丰凤奉封'],
  ['fu', '傅付符福富芙夫扶服'],
  ['gao', '高皋稿告'],
  ['ge', '歌格哥葛戈阁'],
  ['geng', '耿更耕'],
  ['gong', '龚宫公工功共'],
  ['gu', '顾古谷孤故固'],
  ['guan', '关官冠观管'],
  ['guang', '光广'],
  ['gui', '桂贵归鬼'],
  ['guo', '郭国果过'],
  ['ha', '哈'],
  ['hai', '海亥孩'],
  ['han', '韩涵寒含晗汉翰汗轩'],
  ['hang', '航杭行'],
  ['hao', '浩皓昊豪好郝号'],
  ['he', '何河贺和荷赫合禾'],
  ['hei', '黑'],
  ['heng', '恒衡横'],
  ['hong', '洪红宏鸿虹弘'],
  ['hou', '侯后厚猴'],
  ['hu', '胡湖虎护呼狐'],
  ['hua', '华花桦画化话'],
  ['huai', '怀淮'],
  ['huan', '欢环焕幻换'],
  ['huang', '黄皇煌凰荒'],
  ['hui', '慧辉惠卉灰回会汇'],
  ['huo', '霍火活获'],
  ['ji', '吉季纪继基奇集极计记际寂寄'],
  ['jia', '家佳嘉加贾佳假驾'],
  ['jian', '建健剑简坚见间浅尖'],
  ['jiang', '姜蒋江将疆奖讲酱'],
  ['jiao', '焦娇娇交觉教叫'],
  ['jie', '杰洁捷结界姐解街借'],
  ['jin', '金锦津今进近劲紧尽'],
  ['jing', '静晶京景敬经精境镜井'],
  ['jiu', '九久酒旧就'],
  ['ju', '菊橘居举聚剧'],
  ['juan', '娟卷眷'],
  ['jun', '俊军君钧峻骏均'],
  ['kai', '凯开楷'],
  ['kan', '侃看刊'],
  ['kang', '康抗慷'],
  ['ke', '柯可科克客刻颗'],
  ['kong', '孔空控'],
  ['ku', '酷苦库'],
  ['kuan', '宽款'],
  ['kuang', '旷匡狂'],
  ['kui', '奎葵魁'],
  ['kun', '坤昆鲲'],
  ['lai', '赖来莱'],
  ['lan', '蓝兰岚澜懒'],
  ['lang', '浪郎朗狼'],
  ['lao', '老劳捞'],
  ['le', '乐勒'],
  ['lei', '雷磊蕾类泪'],
  ['leng', '冷棱'],
  ['li', '李黎理丽莉力立利礼厉栗励离里'],
  ['lian', '连莲联廉恋练'],
  ['liang', '梁良亮靓凉两量'],
  ['liao', '廖辽聊了料'],
  ['lie', '烈列猎'],
  ['lin', '林琳霖临邻鳞'],
  ['ling', '凌玲铃灵龄菱零领令'],
  ['liu', '刘柳流留六'],
  ['long', '龙隆胧'],
  ['lou', '娄楼露'],
  ['lu', '卢陆鹿露路鲁禄录旅'],
  ['luan', '鸾乱'],
  ['lun', '伦轮论'],
  ['luo', '罗洛络落骆'],
  ['lv', '吕律绿旅'],
  ['ma', '马玛麻妈码'],
  ['mai', '麦迈卖买'],
  ['man', '曼漫满慢'],
  ['mao', '毛茂猫冒'],
  ['mei', '美梅玫眉魅妹每没'],
  ['men', '门闷'],
  ['meng', '孟梦蒙萌猛'],
  ['mi', '米密蜜迷觅谜'],
  ['mian', '绵棉眠'],
  ['miao', '苗妙喵渺'],
  ['min', '敏民闽旻悯'],
  ['ming', '明铭鸣茗名命冥'],
  ['mo', '莫墨默魔摩末陌'],
  ['mu', '木牧慕穆沐目母'],
  ['na', '娜纳那拿呐'],
  ['nan', '南楠男难暖'],
  ['ni', '妮尼泥你逆霓'],
  ['nian', '年念'],
  ['ning', '宁凝柠'],
  ['niu', '牛纽妞'],
  ['nong', '农浓'],
  ['nu', '努怒'],
  ['nuo', '诺娜'],
  ['ou', '欧偶鸥'],
  ['pa', '帕怕趴'],
  ['pan', '潘盼盘攀'],
  ['pang', '庞胖旁'],
  ['pei', '裴佩培沛配'],
  ['peng', '彭鹏朋蓬捧'],
  ['pi', '皮匹'],
  ['piao', '朴飘漂'],
  ['pin', '品频贫'],
  ['ping', '平萍苹屏评'],
  ['po', '破珀坡'],
  ['pu', '朴普浦蒲谱'],
  ['qi', '棋琪琦奇七柒齐启起祈戚祁气企泣'],
  ['qian', '钱千谦浅茜倩牵签前潜'],
  ['qiang', '强蔷墙枪'],
  ['qiao', '乔巧桥俏悄'],
  ['qin', '秦琴钦勤芹亲沁'],
  ['qing', '晴清青轻情庆倾卿'],
  ['qiong', '琼穹'],
  ['qiu', '邱秋丘球求'],
  ['qu', '曲屈区趣'],
  ['quan', '全泉权犬'],
  ['que', '雀缺却'],
  ['qun', '群裙'],
  ['ran', '然燃冉染'],
  ['rao', '饶绕'],
  ['ren', '任人仁忍认'],
  ['ri', '日'],
  ['rong', '荣容蓉融戎'],
  ['rou', '柔肉'],
  ['ru', '如茹儒汝入'],
  ['ruan', '阮软'],
  ['rui', '瑞锐蕊睿'],
  ['run', '润闰'],
  ['ruo', '若弱'],
  ['sa', '萨撒飒'],
  ['sai', '赛塞'],
  ['san', '三散伞'],
  ['sang', '桑丧'],
  ['sha', '沙莎砂傻'],
  ['shan', '山珊善闪杉陕单'],
  ['shang', '尚商上赏'],
  ['shao', '邵少烧哨绍'],
  ['she', '佘社舍蛇'],
  ['shen', '沈深神申审慎身'],
  ['sheng', '盛生声升胜圣省'],
  ['shi', '石时诗十史施师实识世市是事'],
  ['shou', '守手首寿瘦'],
  ['shu', '舒书淑树数叔殊暑'],
  ['shuai', '帅率'],
  ['shuang', '双霜爽'],
  ['shui', '水睡谁'],
  ['shun', '顺瞬舜'],
  ['shuo', '硕说烁'],
  ['si', '思斯丝司四似死'],
  ['song', '宋松颂送'],
  ['su', '苏素肃速宿塑'],
  ['sui', '岁碎随穗'],
  ['sun', '孙损笋'],
  ['suo', '索锁所'],
  ['ta', '塔踏他她它'],
  ['tai', '太泰台态'],
  ['tan', '谭谈坦潭弹叹炭'],
  ['tang', '唐糖汤堂躺'],
  ['tao', '陶涛桃淘逃套'],
  ['teng', '腾滕藤'],
  ['tian', '田甜天添填'],
  ['tiao', '跳条挑'],
  ['tie', '铁贴'],
  ['ting', '婷廷庭停听亭挺'],
  ['tong', '童彤桐同通统痛瞳'],
  ['tou', '头透投'],
  ['tu', '涂图土兔途'],
  ['tuan', '团'],
  ['tui', '推退'],
  ['tuo', '拓托脱驼'],
  ['wa', '娃瓦挖'],
  ['wan', '万婉晚弯湾玩完'],
  ['wang', '王汪望忘网往旺'],
  ['wei', '魏卫唯维微伟威薇韦为未味位围'],
  ['wen', '文雯闻温稳问吻'],
  ['weng', '翁嗡'],
  ['wo', '我握卧'],
  ['wu', '吴伍武五舞无雾物午乌巫'],
  ['xi', '西希熙曦溪夕惜喜系细戏息席习洗'],
  ['xia', '夏霞侠峡下吓'],
  ['xian', '仙贤显宪献先现线限咸'],
  ['xiang', '翔祥香湘向想响象相'],
  ['xiao', '萧肖晓小潇笑校消宵霄'],
  ['xie', '谢写斜鞋邪协'],
  ['xin', '欣心新鑫馨辛信薪'],
  ['xing', '星兴行幸性醒杏姓'],
  ['xiong', '熊雄兄胸'],
  ['xiu', '秀修袖绣休'],
  ['xu', '徐许旭叙续虚须需序'],
  ['xuan', '轩宣萱炫玄旋选悬'],
  ['xue', '薛雪学血'],
  ['xun', '迅讯勋寻巡循旬'],
  ['ya', '雅亚丫压芽鸦鸭'],
  ['yan', '颜严言炎燕研艳彦烟岩延演眼盐沿'],
  ['yang', '杨洋阳央养扬样羊'],
  ['yao', '姚瑶遥耀妖药要咬'],
  ['ye', '叶夜野也业爷耶'],
  ['yi', '易一伊依艺意亿亦益奕弈逸仪宜怡义忆翼毅译'],
  ['yin', '尹音银印引隐饮因阴吟'],
  ['ying', '英颖莹樱影映迎鹰应营盈'],
  ['yong', '永勇泳拥咏用庸'],
  ['you', '悠优幽忧游由友有又右幼尤油'],
  ['yu', '于余鱼雨羽语宇玉郁育御预遇愈喻欲豫与'],
  ['yuan', '袁元原源缘远圆愿院苑'],
  ['yue', '悦月越岳乐跃约'],
  ['yun', '云韵芸允运匀晕'],
  ['zai', '在再载灾'],
  ['zan', '赞暂'],
  ['zang', '藏葬'],
  ['zao', '早造枣'],
  ['ze', '泽则责择'],
  ['zeng', '曾增赠'],
  ['zha', '扎渣炸'],
  ['zhai', '翟宅摘债'],
  ['zhan', '詹展战站占斩'],
  ['zhang', '张章长掌丈帐'],
  ['zhao', '赵兆照招朝找召'],
  ['zhe', '哲折者这遮'],
  ['zhen', '真珍振震镇甄针阵'],
  ['zheng', '郑正政争整证征'],
  ['zhi', '志智之知芝枝织直值纸指至置治致'],
  ['zhong', '钟中忠终众重种'],
  ['zhou', '周舟洲昼宙'],
  ['zhu', '朱珠竹主祝住注助著筑猪'],
  ['zhuan', '专转传'],
  ['zhuang', '庄壮装状'],
  ['zhui', '追坠'],
  ['zhun', '准'],
  ['zhuo', '卓琢捉桌'],
  ['zi', '紫子梓姿资自字滋'],
  ['zong', '宗总纵综'],
  ['zou', '邹走奏'],
  ['zu', '祖族足组阻'],
  ['zuan', '钻'],
  ['zui', '最醉嘴罪'],
  ['zun', '尊遵'],
  ['zuo', '左佐作做座坐昨'],
];

const CHAR_TO_PINYIN = new Map<string, string>();
for (const [py, chars] of PINYIN_GROUPS) {
  for (const ch of chars) {
    if (!CHAR_TO_PINYIN.has(ch)) {
      CHAR_TO_PINYIN.set(ch, py);
    }
  }
}

const CJK_ONLY_RE = /^[\u4e00-\u9fff]+$/;
const BENIGN_ARTIST_PREFIX_SUFFIX_RE =
  /^(?:摩登兄弟|乐队|歌手|音乐人|翻唱|official|the\s+)|(?:的?官方频道|官方号|官方账号|官方|工作室|音乐工作室|音乐频道|频道|official\s*artist\s*channel|official\s*channel|official\s*music|official|vevo|-\s*topic|topic)$/gi;

function isPureSimplifiedCjk(text: string): boolean {
  return text.length >= 2 && CJK_ONLY_RE.test(text);
}

/**
 * Strips ONLY verified benign wrapper prefixes/suffixes (e.g. "- Topic", "工作室", "摩登兄弟")
 * WITHOUT stripping arbitrary extra Chinese characters like "小" or duplicated trailing chars.
 */
export function stripBenignArtistDecorations(raw: string): string {
  const simp = toSimplifiedChinese(raw.normalize('NFKC').trim());
  const stripped = simp
    .replace(BENIGN_ARTIST_PREFIX_SUFFIX_RE, '')
    .replace(BENIGN_ARTIST_PREFIX_SUFFIX_RE, '')
    .trim();
  return normalizeComparable(stripped || simp);
}

function toPinyinSequence(cjk: string): string[] | null {
  const seq: string[] = [];
  for (const ch of cjk) {
    const py = CHAR_TO_PINYIN.get(ch);
    if (!py) return null;
    seq.push(py);
  }
  return seq;
}

export type KnockoffKind = 'HOMOPHONE' | 'EXTRA_OR_MISSING_CHAR' | 'LOOKALIKE_CHAR' | 'BLOCKED_ARTIST';

export interface ArtistKnockoffCheckResult {
  isKnockoff: boolean;
  kind?: KnockoffKind;
  reason?: string;
}

/**
 * Checks whether two single CJK artist tokens look like a knockoff / lookalike cover artist pair:
 * - Identical pinyin with different characters (e.g. "姜姜" vs "蒋蒋", "周杰伦" vs "周杰轮", "陈奕迅" vs "陈一迅")
 * - Extra or missing character on a short CJK name (e.g. "王菲" vs "王菲菲", "阿七" vs "小阿七", "林俊杰" vs "小林俊杰", "陈雪凝" vs "陈雪")
 * - Single-character substitution in a 2-4 char CJK name (e.g. "毛不易" vs "毛不二", "薛之谦" vs "薛之千")
 */
export function detectCjkTokenKnockoff(
  sourceTokenRaw: string,
  candTokenRaw: string,
): ArtistKnockoffCheckResult {
  const a = stripBenignArtistDecorations(sourceTokenRaw).replace(/\s+/g, '');
  const b = stripBenignArtistDecorations(candTokenRaw).replace(/\s+/g, '');
  if (!a || !b || a === b) return { isKnockoff: false };
  if (!isPureSimplifiedCjk(a) || !isPureSimplifiedCjk(b)) {
    return { isKnockoff: false };
  }

  // 1) Extra or missing character substring (e.g. 王菲 vs 王菲菲, 林俊杰 vs 小林俊杰, 陈雪凝 vs 陈雪)
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  const lenDiff = longer.length - shorter.length;
  if (lenDiff >= 1 && lenDiff <= 3 && shorter.length >= 2 && longer.includes(shorter)) {
    return {
      isKnockoff: true,
      kind: 'EXTRA_OR_MISSING_CHAR',
      reason: `疑似增减字山寨/翻唱歌手（源：${sourceTokenRaw} vs 候选：${candTokenRaw}）`,
    };
  }

  // 2) Same-length 2-5 char CJK names with different characters
  if (a.length === b.length && a.length >= 2 && a.length <= 5) {
    let samePos = 0;
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) samePos++;
    }

    const pyA = toPinyinSequence(a);
    const pyB = toPinyinSequence(b);
    if (pyA && pyB) {
      let samePy = 0;
      for (let i = 0; i < pyA.length; i++) {
        if (pyA[i] === pyB[i]) samePy++;
      }
      // Identical pinyin across ALL chars (e.g. 姜姜 vs 蒋蒋, 陈奕迅 vs 陈一迅, 周杰伦 vs 周杰轮)
      if (samePy === pyA.length) {
        return {
          isKnockoff: true,
          kind: 'HOMOPHONE',
          reason: `疑似同音山寨/翻唱歌手（源：${sourceTokenRaw} vs 候选：${candTokenRaw}）`,
        };
      }
      // Near-homophone: 3+ chars with >= n-1 same pinyin, >= 1 shared char, AND at least 1 different char that is homophonic
      if (a.length >= 3 && samePy >= a.length - 1 && samePos >= 1 && samePy > samePos) {
        return {
          isKnockoff: true,
          kind: 'HOMOPHONE',
          reason: `疑似近音山寨/翻唱歌手（源：${sourceTokenRaw} vs 候选：${candTokenRaw}）`,
        };
      }
    }

    // 3) Lookalike 1-char substitution in 2-4 char CJK name (e.g. 毛不易 vs 毛不二, 薛之谦 vs 薛之千)
    if (a.length >= 3 && samePos === a.length - 1) {
      return {
        isKnockoff: true,
        kind: 'LOOKALIKE_CHAR',
        reason: `疑似形近/差一字翻唱歌手（源：${sourceTokenRaw} vs 候选：${candTokenRaw}）`,
      };
    }
  }

  return { isKnockoff: false };
}

/**
 * Checks whether a candidate artist list matches any user-blocked knockoff artist names.
 */
export function findBlockedCoverArtist(
  candArtists: string[],
  blockedArtists?: Set<string> | string[] | null,
): string | null {
  if (!blockedArtists) return null;
  const blockedSet =
    blockedArtists instanceof Set
      ? blockedArtists
      : new Set(blockedArtists.map((x) => normalizeComparable(x)).filter(Boolean));
  if (blockedSet.size === 0) return null;

  for (const raw of candArtists) {
    const norm = normalizeComparable(raw);
    if (norm && blockedSet.has(norm)) return raw;
    const stripped = stripBenignArtistDecorations(raw);
    if (stripped && blockedSet.has(stripped)) return raw;
  }
  return null;
}
