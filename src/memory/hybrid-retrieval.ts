import type { DatabaseSync } from "node:sqlite";
import type { Item } from "./memory-manager.ts";
import { scored, TOP_K } from "./retrieval.ts";

const segmenter = new Intl.Segmenter("zh", { granularity: "word" });
const stop = new Set("怎么 如何 什么 多少 是不是 用的 我们 这个 那个 请问 哪些 需要 可以 之前 以前 现在 上次 昨天 最近 有没有 继续 查询".split(" "));
export function words(text: string) {
  const terms = new Set<string>();
  for (const token of segmenter.segment(text.toLowerCase())) {
    if (!token.isWordLike || token.segment.length < 2 || stop.has(token.segment)) continue;
    terms.add(token.segment);
    if (/^\p{Script=Han}{3,}$/u.test(token.segment)) {
      for (let i = 1; i < token.segment.length; i++) terms.add(token.segment.slice(i - 1, i + 1));
    }
  }
  return [...terms];
}

const environments = [
  /测试(?:环境|服|站|库|端口)|\btest\b/i, /生产(?:环境|服|库|端口)?|正式(?:环境|服|站|库)|\bprod(?:uction)?\b/i,
  /开发(?:环境|服|库)|\bdev\b/i, /预发(?:环境|布)?|\bstaging\b/i,
];

// 只对有明确限定的信息做排除。没有指定环境时，保留多个环境供用户区分。
export function constraints(query: string) {
  const omitted: string[] = [];
  const positive = query.replace(/(?:不查|不要查|排除|不考虑|忽略|不要返回)([^，。！？,;\n]+)/g,
    (_, clause: string) => { omitted.push(clause); return " "; });
  const envs = environments.filter(r => r.test(positive));
  const subjects = (s: string) => [...s.matchAll(/([\p{L}\d_-]{2,32}?)(?:服务|接口)/gu)]
    .map(m => m[1].split(/(?:查询|查一下|只查|查|关于|调|一下|和|与|还是|以及|的|请问|请给我|一下子|看|把|问)/).at(-1)!)
    .map(s=>s.replace(/^(?:测试|正式|生产|开发|预发)(?:环境|站|服)?/,""))
    .filter(s => s.length >= 2 && !/^(这个|那个|哪个|所有|什么|一个|微服务)$/.test(s));
  const include = subjects(positive), exclude = omitted.flatMap(subjects);
  const attribute = positive.match(/端口|版本号|负责人|截止日期|域名|邮箱|电话号码/)?.[0];
  // 两份材料可能都有“截止日期”，仅字段相同不能算命中了用户问的对象。
  const qualifiers = attribute ? words(positive.split(attribute)[0])
    .filter(t=>!["查询","告诉","请问","帮忙","一下","看看","这个","那个","项目","当前","关于","一份","这份","那份"].includes(t)) : [];
  // 问具体材料的字段时，通用的材料类型相同还不够。只说「报告」时仍允许查所有报告。
  const documents = qualifiers.filter(t=>/^(报告|文档|方案|计划|纪要|清单|报表|手册)$/.test(t));
  const modifiers = qualifiers.filter(t=>!documents.includes(t));
  return (item: Item) => {
    if (item.kind === "preference") return true;
    const text = (item.name + " " + item.value).toLowerCase();
    if (qualifiers.length && !qualifiers.some(t=>text.includes(t))) return false;
    if (documents.length && modifiers.length &&
        (!documents.some(t=>text.includes(t)) || !modifiers.some(t=>text.includes(t)))) return false;
    if (attribute && !text.includes(attribute) && !(attribute==="端口" && /\bport\b|:\d{2,5}\b/i.test(text))) return false;
    if (envs.length && environments.some(r => r.test(text)) && !envs.some(r => r.test(text))) return false;
    if (omitted.some(s => environments.some(r => r.test(s) && r.test(text)))) return false;
    if (exclude.some(s => text.includes(s.toLowerCase()))) return false;
    if (include.length && /服务|接口/.test(text) && !include.some(s => text.includes(s.toLowerCase()))) return false;
    return true;
  };
}

// 临时索引只在本连接中可见，按已筛选的候选集构建，不把删除过的记忆持久化到第二套库。
export function lexical(db: DatabaseSync, items: Item[], query: string) {
  const keys = words(query).slice(0, 48);
  const scores = new Map<Item, number>();
  if (!keys.length || !items.length) return scores;
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.recall_fts USING fts5(body); DELETE FROM temp.recall_fts");
  const insert = db.prepare("INSERT INTO temp.recall_fts(rowid,body) VALUES (?,?)");
  const tokens = items.map(m => words(m.name + " " + m.value));
  for (const [i, terms] of tokens.entries()) insert.run(i + 1, terms.join(" "));
  const rows = db.prepare("SELECT rowid FROM temp.recall_fts WHERE body MATCH ? ORDER BY rank")
    .all(keys.map(t => '"' + t.replaceAll('"','""') + '"').join(" OR "));
  for (const row of rows) {
    const i = Number(row.rowid) - 1;
    const count = keys.filter(t => tokens[i].includes(t)).length;
    const coverage = count / Math.min(keys.length, Math.max(2, tokens[i].length));
    if (count >= 2 || coverage >= 0.5 || keys.some(k => k.length >= 3 && items[i].name.toLowerCase().includes(k))) {
      scores.set(items[i], Math.min(1, coverage));
    }
  }
  return scores;
}

type Hit = ReturnType<typeof scored<Item>>;
export function fuse(db: DatabaseSync, items: Item[], query: string, vectorHits: Hit[], now = Date.now()) {
  const pool = items;
  const hits = vectorHits;
  const keywords = lexical(db, pool, query);
  for (const m of pool) if (query.includes(m.name)) keywords.set(m, 1);
  const byWord = [...keywords].sort((a, b) => b[1] - a[1]).map(([m]) => m);
  const semantic = new Map(hits.map((hit, i) => [hit.item, { ...hit, position: i }]));
  const positions = new Map(byWord.map((m, i) => [m, i]));
  const rrf = (position?: number) => position === undefined ? 0 : 10 / (10 + position);
  return Array.from(new Set([...semantic.keys(), ...byWord])).flatMap(item => {
    const v = semantic.get(item), w = keywords.get(item) ?? 0;
    // 只有一个检索渠道匹配时要求更强的证据，允许结果为空。
    if (!v && w < 0.5 || !w && (v?.relevance ?? 0) < 0.61) return [];
    const h = scored(item, Math.max(v?.relevance ?? 0, w), now);
    const score = 0.5 * h.score + 0.25 * (rrf(v?.position) + rrf(positions.get(item)));
    return [{ ...h, score, via: v ? w ? "混合检索" : "语义检索" : "关键词" }];
  }).sort((a,b) => b.score - a.score).slice(0, TOP_K);
}
