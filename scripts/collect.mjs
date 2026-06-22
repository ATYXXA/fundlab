import { mkdir, readFile, writeFile } from 'node:fs/promises';
import vm from 'node:vm';
import { createHash } from 'node:crypto';

const args = Object.fromEntries(process.argv.slice(2).map(v => {
  const [k, value = 'true'] = v.replace(/^--/, '').split('='); return [k, value];
}));
const limit = args.limit ? Number(args.limit) : Infinity;
const concurrency = Number(args.concurrency || 8);
const now = args.date ? new Date(`${args.date}T12:00:00+08:00`) : new Date();
const day = d => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
const addYears = (d, n) => { const x = new Date(d); x.setFullYear(x.getFullYear() + n); return x; };
const start3y = day(addYears(now, -3));
const endDate = day(now);
const outDir = new URL('../public/data/', import.meta.url);
const cacheDir = new URL('../.cache/', import.meta.url);
const collectionErrors = [];
await Promise.all([mkdir(outDir, { recursive: true }), mkdir(cacheDir, { recursive: true })]);

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function fetchText(url, cacheKey, maxAgeHours = 18) {
  const file = new URL(`${cacheKey.replace(/[^\w.-]/g, '_')}.txt`, cacheDir);
  try {
    const cached = JSON.parse(await readFile(file, 'utf8'));
    if (Date.now() - cached.time < maxAgeHours * 3600e3) return cached.body;
  } catch {}
  let error;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const res = await fetch(url, { headers: { referer: 'https://fund.eastmoney.com/', 'user-agent': 'Mozilla/5.0 FundHoldingsLab/0.1' }, signal: AbortSignal.timeout(25000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.text();
      await writeFile(file, JSON.stringify({ time: Date.now(), body }), 'utf8');
      return body;
    } catch (e) { error = e; await sleep(500 * 2 ** attempt); }
  }
  throw error;
}

function parseJsVariable(text, variable) {
  const context = Object.create(null);
  vm.runInNewContext(`${text};this.result=${variable}`, context, { timeout: 1000 });
  return context.result;
}

async function getRank(type) {
  const p = new URLSearchParams({ op: 'ph', dt: 'kf', ft: type, rs: '', gs: '0', sc: '3nzf', st: 'desc', sd: start3y, ed: endDate, qdii: '', tabSubtype: ',,,,,', pi: '1', pn: '50000', dx: '1', v: String(Date.now()) });
  const text = await fetchText(`https://fund.eastmoney.com/data/rankhandler.aspx?${p}`, `rank-${type}-${start3y}-${endDate}`);
  const data = parseJsVariable(text, 'rankData');
  return data.datas.map(s => {
    const v = s.split(',');
    const rawType = ({ gp: '股票型', hh: '混合型', zs: '指数型' })[type];
    const strategyType = rawType === '指数型' ? (v[1].includes('增强') ? '指数增强基金' : '被动基金') : '主动基金';
    return { code: v[0], name: v[1], rawType, strategyType, navDate: v[3], oneMonthReturn: num(v[8]), threeMonthReturn: num(v[9]), sixMonthReturn: num(v[10]), oneYearReturn: num(v[11]), threeYearReturn: num(v[13]), sinceReturn: num(v[15]), inceptionDate: v[16], intervalReturn: num(v[18]) };
  });
}

async function getFundMetrics(fund) {
  const p = new URLSearchParams({ FCODE: fund.code, deviceid: 'FundHoldingsLab', plat: 'Android', product: 'EFund', version: '6.3.8' });
  try {
    const json = JSON.parse(await fetchText(`https://fundmobapi.eastmoney.com/FundMNewApi/FundMNBasicInformation?${p}`, `fund-metrics-${fund.code}`, 24));
    const x = json.Datas || {};
    return { ...fund, oneMonthReturn: num(x.SYL_Y) ?? fund.oneMonthReturn, threeMonthReturn: num(x.SYL_3Y) ?? fund.threeMonthReturn, sixMonthReturn: num(x.SYL_6Y) ?? fund.sixMonthReturn, oneYearReturn: num(x.SYL_1N) ?? fund.oneYearReturn, sinceReturn: num(x.SYL_LN) ?? fund.sinceReturn, maxDrawdown1Y: num(x.MAXRETRA1), sharpe1Y: num(x.SHARP1), detailedType: x.FTYPE || fund.rawType };
  } catch (error) {
    collectionErrors.push({ stage: 'fund-metrics', code: fund.code, name: fund.name, message: error.message });
    return { ...fund, maxDrawdown1Y: null, sharpe1Y: null, detailedType: fund.rawType };
  }
}

const num = value => { const cleaned = String(value ?? '').replace(/[% ,]/g, '').trim(); if (!cleaned) return null; const n = Number(cleaned); return Number.isFinite(n) ? n : null; };
const yearsBetween = (a, b) => (new Date(b) - new Date(a)) / 365.2425 / 864e5;
const portfolioName = name => name.replace(/(?:联接)?[A-CE-IY]$/i, '').replace(/人民币$/, '').trim();

async function getBenchmark() {
  const p = new URLSearchParams({ secid: '1.000300', klt: '101', fqt: '0', beg: day(addYears(now, -4)).replaceAll('-', ''), end: endDate.replaceAll('-', ''), fields1: 'f1,f2,f3,f4,f5,f6', fields2: 'f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61' });
  const data = JSON.parse(await fetchText(`https://push2his.eastmoney.com/api/qt/stock/kline/get?${p}`, `csi300-${endDate}`)).data;
  return data.klines.map(x => { const v = x.split(','); return { date: v[0], close: Number(v[2]) }; });
}

function benchmarkReturn(series, start, end) {
  const first = series.find(v => v.date >= start && v.date <= end);
  const last = [...series].reverse().find(v => v.date <= end && (!first || v.date >= first.date));
  return first && last ? (last.close / first.close - 1) * 100 : null;
}

function completedQuarters() {
  const currentQ = Math.floor(now.getMonth() / 3) + 1;
  let y = now.getFullYear(), q = currentQ - 1;
  if (!q) { q = 4; y--; }
  const result = [];
  for (let i = 0; i < 12; i++) { result.push({ year: y, quarter: q, date: `${y}-${String(q * 3).padStart(2, '0')}-${q === 1 || q === 4 ? 31 : 30}` }); if (--q === 0) { q = 4; y--; } }
  return result.reverse();
}

function decodeHtml(s) { return s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/<[^>]+>/g, '').trim(); }
function parseHoldings(html, fund) {
  const sections = [...html.matchAll(/(\d{4})年([1-4])季度股票投资明细[\s\S]*?<tbody>([\s\S]*?)<\/tbody>/g)];
  const rows = [];
  for (const section of sections) {
    const [, year, quarter, body] = section;
    for (const row of [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].slice(0, 10)) {
      const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(x => decodeHtml(x[1]));
      if (cells.length < 7 || !/^\d{6}$/.test(cells[1])) continue;
      rows.push({ fundCode: fund.code, fundName: fund.name, portfolio: fund.portfolio, period: `${year}Q${quarter}`, stockCode: cells[1], stockName: cells[2], rank: Number.parseInt(cells[0]), weight: num(cells.at(-3)), sharesWan: num(cells.at(-2)), marketValueWan: num(cells.at(-1)) });
    }
  }
  return rows;
}

async function getFundHoldings(fund, years) {
  const all = [];
  for (const year of years) {
    const url = `https://fundf10.eastmoney.com/FundArchivesDatas.aspx?type=jjcc&code=${fund.code}&topline=10&year=${year}&month=12`;
    const text = await fetchText(url, `holdings-${fund.code}-${year}`, 168);
    const data = parseJsVariable(text, 'apidata');
    all.push(...parseHoldings(data.content || '', fund));
  }
  return all;
}

// 沪市 5/6 开头使用 market=1；深市及北交所 4/8/920 使用 market=0。
const secid = code => `${/^[56]/.test(code) ? 1 : 0}.${code}`;
async function getIndustry(code) {
  const p = new URLSearchParams({ secid: secid(code), fields: 'f57,f58,f127,f128,f129' });
  try {
    const json = JSON.parse(await fetchText(`https://push2.eastmoney.com/api/qt/stock/get?${p}`, `industry-${code}`, 720));
    return { industry: json.data?.f127 || '未分类', region: json.data?.f128 || '', concepts: (json.data?.f129 || '').split(',').filter(Boolean) };
  } catch { return { industry: '未分类', region: '', concepts: [] }; }
}

async function getIndustries(codes) {
  const chunks = [];
  for (let i = 0; i < codes.length; i += 80) chunks.push(codes.slice(i, i + 80));
  const groups = await mapLimit(chunks, async group => {
    const p = new URLSearchParams({ fltt: '2', invt: '2', fields: 'f12,f14,f100', secids: group.map(secid).join(',') });
    // 保持代码列表作为缓存键；市场规则修订时，仅对旧响应缺失的证券补采。
    const hash = createHash('sha1').update(group.join(',')).digest('hex').slice(0, 16);
    try {
      const json = JSON.parse(await fetchText(`https://push2delay.eastmoney.com/api/qt/ulist.np/get?${p}`, `industry-batch-${hash}`, 720));
      return (json.data?.diff || []).map(x => [x.f12, { industry: x.f100 || '未分类', region: '', concepts: [] }]);
    } catch (error) {
      collectionErrors.push({ stage: 'industry', codes: group.join(','), message: error.message });
      return group.map(code => [code, { industry: '未分类', region: '', concepts: [] }]);
    }
  }, Math.min(concurrency, 6));
  const result = Object.fromEntries(groups.flat());
  const missing = codes.filter(code => !result[code]);
  if (missing.length) {
    const p = new URLSearchParams({ fltt: '2', invt: '2', fields: 'f12,f14,f100', secids: missing.map(secid).join(',') });
    const hash = createHash('sha1').update(`missing-market-v2:${missing.map(secid).join(',')}`).digest('hex').slice(0, 16);
    try {
      const json = JSON.parse(await fetchText(`https://push2delay.eastmoney.com/api/qt/ulist.np/get?${p}`, `industry-batch-${hash}`, 720));
      for (const x of json.data?.diff || []) result[x.f12] = { industry: x.f100 || '未分类', region: '', concepts: [] };
    } catch (error) { collectionErrors.push({ stage: 'industry', codes: missing.join(','), message: error.message }); }
  }
  return result;
}

async function mapLimit(items, fn, n = concurrency) {
  const result = new Array(items.length); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (cursor < items.length) { const i = cursor++; result[i] = await fn(items[i], i); } }));
  return result;
}

console.log(`采集区间：${start3y} 至 ${endDate}`);
const [rankGroups, benchmark] = await Promise.all([Promise.all(['gp', 'hh', 'zs'].map(getRank)), getBenchmark()]);
const allFunds = rankGroups.flat();
const uniqueCodes = [...new Map(allFunds.map(f => [f.code, f])).values()].filter(f => !/QDII/i.test(f.name));
const screened = uniqueCodes.map(f => {
  const young = yearsBetween(f.inceptionDate, f.navDate) < 3;
  const start = young ? f.inceptionDate : start3y;
  const fundReturn = young ? f.sinceReturn : f.intervalReturn;
  const benchmarkValue = benchmarkReturn(benchmark, start, f.navDate);
  return { ...f, portfolio: portfolioName(f.name), comparisonWindow: young ? '成立以来' : '近3年', comparisonStart: start, fundReturn, benchmarkReturn: benchmarkValue, excessReturn: fundReturn != null && benchmarkValue != null ? fundReturn - benchmarkValue : null };
}).filter(f => f.excessReturn > 0);

const representativePriority = name => name.endsWith('A') ? 0 : /[C-CE-IY]$/.test(name) ? 2 : 1;
const portfolios = new Map();
for (const fund of screened.sort((a, b) => representativePriority(a.name) - representativePriority(b.name))) {
  if (!portfolios.has(fund.portfolio)) portfolios.set(fund.portfolio, fund);
}
const deduped = [...portfolios.values()].sort((a, b) => b.excessReturn - a.excessReturn);
let selected = deduped.slice(0, limit);
console.log(`全市场 ${uniqueCodes.length} 个份额，跑赢 ${screened.length} 个份额，合并份额后 ${deduped.length} 只组合；本次采集 ${selected.length} 只。`);
selected = await mapLimit(selected, async (fund, i) => {
  if (selected.length <= 100 || i % 100 === 0) console.log(`[绩效 ${i + 1}/${selected.length}] ${fund.code} ${fund.name}`);
  return getFundMetrics(fund);
}, Math.min(concurrency, 16));
const quarters = completedQuarters();
const years = [...new Set(quarters.map(q => q.year))];
const holdingGroups = await mapLimit(selected, async (f, i) => {
  if (selected.length <= 100 || i % 25 === 0) console.log(`[${i + 1}/${selected.length}] ${f.code} ${f.name}`);
  try { return await getFundHoldings(f, years); }
  catch (error) { collectionErrors.push({ stage: 'holdings', code: f.code, name: f.name, message: error.message }); return []; }
});
let holdings = holdingGroups.flat().filter(h => quarters.some(q => `${q.year}Q${q.quarter}` === h.period));
const stocks = [...new Set(holdings.map(h => h.stockCode))];
const stockMeta = await getIndustries(stocks);
holdings = holdings.map(h => ({ ...h, ...(stockMeta[h.stockCode] || { industry: '未分类', region: '', concepts: [] }) }));

const holdingErrors = collectionErrors.filter(e => e.stage === 'holdings').length;
const industryErrors = collectionErrors.filter(e => e.stage === 'industry').length;
const metricsErrors = collectionErrors.filter(e => e.stage === 'fund-metrics').length;
const output = {
  meta: { generatedAt: new Date().toISOString(), source: '东方财富/天天基金公开页面与行情接口', benchmark: '沪深300', method: '成立满3年使用近3年同区间收益；不足3年使用成立以来同区间收益。纳入股票、混合、指数基金；按组合合并收费份额，并划分为主动、指数增强、被动基金。', fullMarketShareClasses: uniqueCodes.length, outperformingShareClasses: screened.length, eligiblePortfolios: deduped.length, collectedPortfolios: selected.length, successfulPortfolios: selected.length - holdingErrors, failedPortfolios: holdingErrors, fundMetricsFailures: metricsErrors, industryBatchFailures: industryErrors, isComplete: selected.length === deduped.length && collectionErrors.length === 0, requestedQuarters: quarters.map(q => `${q.year}Q${q.quarter}`), holdingRows: holdings.length, classifiedRows: holdings.filter(h => h.industry && h.industry !== '未分类').length },
  funds: selected,
  benchmark,
  holdings,
  errors: collectionErrors
};
await writeFile(new URL('dataset.json', outDir), JSON.stringify(output), 'utf8');
console.log(`完成：${holdings.length} 条前十大持仓，${stocks.length} 只股票。`);
