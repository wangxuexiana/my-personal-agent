// 只给有标准答案的题算排序指标。空答案题单独统计错误召回率。
export function scoreQuery(expected: string[], actual: string[], k: number) {
  if (!expected.length) return null;
  const relevant = actual.slice(0, k).map(id => expected.includes(id));
  const correct = relevant.filter(Boolean).length;
  const first = relevant.indexOf(true);
  const weight = (index: number) => 1 / Math.log2(index + 2);
  const dcg = relevant.reduce((sum, hit, i) => sum + (hit ? weight(i) : 0), 0);
  const ideal = expected.slice(0, k).reduce((sum, _, i) => sum + weight(i), 0);
  return {
    recall: correct / expected.length,
    // 无返回时精确率无定义，漏检由召回率体现。
    precision: relevant.length ? correct / relevant.length : null,
    reciprocalRank: first < 0 ? 0 : 1 / (first + 1),
    ndcg: dcg / ideal,
  };
}

function mean(values: number[]) {
  return values.length ? values.reduce((sum, x) => sum + x, 0) / values.length : null;
}

type Result = {
  scores: ReturnType<typeof scoreQuery>;
  actualIds: string[];
  leakedIds: string[];
  elapsedMs: number;
};

export function summarize(results: Result[]) {
  const positives = results.flatMap(r => r.scores ? [r.scores] : []);
  const negatives = results.filter(r => !r.scores);
  const times = results.map(r => r.elapsedMs).sort((a, b) => a - b);
  return {
    positiveCount: positives.length,
    negativeCount: negatives.length,
    recall: mean(positives.map(s => s.recall)),
    precision: mean(positives.flatMap(s => s.precision === null ? [] : [s.precision])),
    mrr: mean(positives.map(s => s.reciprocalRank)),
    ndcg: mean(positives.map(s => s.ndcg)),
    falsePositiveRate: mean(negatives.map(r => Number(r.actualIds.length > 0))),
    projectLeakRate: mean(results.map(r => Number(r.leakedIds.length > 0))),
    p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
  };
}
