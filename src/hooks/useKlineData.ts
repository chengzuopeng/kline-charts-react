import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import { StockSDK } from 'stock-sdk';
import type {
  KlineData,
  KlineWithIndicators,
  TimelineData,
  PeriodType,
  MarketType,
  AdjustType,
  IndicatorType,
  KLineDataProvider,
  TimelineResult,
  SDKOptions,
  RequestOptions,
  IndicatorOptions,
} from '@/types';
import {
  calcMA,
  calcMACD,
  calcBOLL,
  calcKDJ,
  calcRSI,
  calcWR,
  calcBIAS,
  calcCCI,
  calcATR,
  calcOBV,
  calcROC,
  calcDMI,
  calcSAR,
  calcKC,
} from '@/utils/indicators';
import { DataCache, getTTLByPeriod } from '@/utils/cache';
import { isTimelinePeriod, type TimelinePeriod } from '@/utils/period';
import { formatDate } from '@/utils/formatters';

interface UseKlineDataParams {
  symbol: string;
  market: MarketType;
  period: PeriodType;
  adjust: AdjustType;
  dataProvider?: KLineDataProvider;
  sdkOptions?: SDKOptions;
  requestOptions?: RequestOptions;
  indicatorOptions?: IndicatorOptions;
  indicators?: IndicatorType[];
}

interface UseKlineDataResult {
  data: KlineWithIndicators[];
  timelineData: TimelineData[];
  /** 昨收价：仅分时周期有效，由数据源 provider 提供 */
  prevClose: number | null;
  loading: boolean;
  loadingMore: boolean;
  error: Error | null;
  hasMore: boolean;
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
}

// ===== 模块级缓存与请求去重 =====
// 缓存 key 中包含 provider 作用域（自定义 provider 的对象身份 / 默认 provider 的
// sdkOptions 指纹），避免同页多个图表在不同数据源之间互相污染缓存与去重 Promise。
const klineCache = new DataCache<KlineData[]>();
const timelineCache = new DataCache<TimelineResult>();
const pendingKlineRequests = new Map<string, Promise<KlineData[]>>();
const pendingTimelineRequests = new Map<string, Promise<TimelineResult>>();

let providerScopeSeq = 0;
const providerScopeMap = new WeakMap<object, string>();

/**
 * 计算 provider 作用域标识（进入缓存 key）：
 * - 自定义 provider：按对象身份分配稳定 id（消费者应 useMemo 保持引用稳定）
 * - 默认 provider：按 sdkOptions 内容指纹（相同配置共享缓存，不同 baseUrl 隔离）
 */
function getProviderScope(
  dataProvider: KLineDataProvider | undefined,
  sdkOptionsKey: string
): string {
  if (dataProvider) {
    let scope = providerScopeMap.get(dataProvider);
    if (!scope) {
      scope = `p${++providerScopeSeq}`;
      providerScopeMap.set(dataProvider, scope);
    }
    return scope;
  }
  return `sdk:${sdkOptionsKey}`;
}

/**
 * 默认防抖时间（毫秒）
 * 避免快速切换参数时发起过多请求
 */
const DEFAULT_DEBOUNCE_MS = 150;

/**
 * loadMore 每次请求的历史数据条数
 */
const LOAD_MORE_LIMIT = 180;

/** provider 内部昨收缓存的 TTL（避免分时自动刷新反复拉取日 K） */
const PREV_CLOSE_TTL = 10 * 60 * 1000;

const EMPTY_TIMELINE_STATE: { key: string; data: TimelineData[]; prevClose: number | null } = {
  key: '',
  data: [],
  prevClose: null,
};

const EMPTY_KLINE_STATE: { key: string; data: KlineData[] } = { key: '', data: [] };

/**
 * 把 provider.getTimeline 的两种返回形态归一为 TimelineResult。
 * 兼容旧契约（直接返回 TimelineData[]）与新契约（{ data, prevClose }）。
 */
function normalizeTimelineResult(raw: TimelineResult | TimelineData[]): TimelineResult {
  return Array.isArray(raw) ? { data: raw, prevClose: null } : raw;
}

/** 分钟级行情行（聚合为分时序列所需的最小字段集） */
interface MinuteRow {
  time: string;
  close: number | null;
  volume: number | null;
  amount: number | null;
}

/**
 * 把分钟级数据聚合为分时序列：VWAP 均价按交易日重置累计量。
 */
export function aggregateMinuteToTimeline(rows: MinuteRow[]): TimelineData[] {
  let cumAmount = 0;
  let cumVolume = 0;
  let prevDate = '';
  const out: TimelineData[] = [];

  for (const row of rows) {
    if (!row.time || row.time.length < 10) continue;
    const day = row.time.slice(0, 10);
    if (day !== prevDate) {
      cumAmount = 0;
      cumVolume = 0;
      prevDate = day;
    }
    cumAmount += row.amount ?? 0;
    cumVolume += row.volume ?? 0;
    out.push({
      time: row.time,
      price: row.close ?? 0,
      volume: cumVolume,
      amount: cumAmount,
      avgPrice: cumVolume > 0 ? cumAmount / cumVolume : (row.close ?? 0),
    });
  }

  return out;
}

/**
 * 只保留最近 N 个交易日的分钟数据（time 前 10 位为 YYYY-MM-DD）。
 */
export function keepLastTradingDays<T extends { time: string }>(rows: T[], days: number): T[] {
  const dates: string[] = [];
  for (const row of rows) {
    const day = row.time.slice(0, 10);
    if (!dates.includes(day)) dates.push(day);
  }
  if (dates.length <= days) return rows;
  const keep = new Set(dates.slice(-days));
  return rows.filter((row) => keep.has(row.time.slice(0, 10)));
}

/**
 * 创建默认的数据提供者（基于 stock-sdk v2）
 *
 * 已知限制：stock-sdk v2 的 K 线接口不支持逐请求 AbortSignal，
 * 因此内置数据源的请求在网络层不可中止（Hook 侧用 requestId 丢弃过期结果）。
 */
function createDefaultProvider(sdkOptions?: SDKOptions): KLineDataProvider {
  const sdk = new StockSDK(sdkOptions);
  // 昨收缓存（provider 实例内）
  const prevCloseCache = new Map<string, { value: number | null; ts: number }>();

  // 分时价格为不复权实时价，昨收基准同样取不复权日 K 收盘
  const fetchDailyKline = (market: MarketType, symbol: string) => {
    const options = { period: 'daily' as const, adjust: '' as const };
    if (market === 'HK') return sdk.kline.hk(symbol, options);
    if (market === 'US') return sdk.kline.us(symbol, options);
    return sdk.kline.cn(symbol, options);
  };

  /** 取 firstDate（YYYY-MM-DD）之前最近一个交易日的收盘价 */
  const getPrevCloseBefore = async (
    market: MarketType,
    symbol: string,
    firstDate: string
  ): Promise<number | null> => {
    if (!firstDate) return null;
    const cacheKey = `${market}:${symbol}:${firstDate}`;
    const hit = prevCloseCache.get(cacheKey);
    if (hit && Date.now() - hit.ts < PREV_CLOSE_TTL) return hit.value;

    try {
      const daily = await fetchDailyKline(market, symbol);
      let value: number | null = null;
      for (let i = daily.length - 1; i >= 0; i--) {
        const item = daily[i];
        if (item && item.date < firstDate && item.close != null) {
          value = item.close;
          break;
        }
      }
      prevCloseCache.set(cacheKey, { value, ts: Date.now() });
      return value;
    } catch {
      // 昨收获取失败时降级为无基准，不阻塞分时主数据
      return null;
    }
  };

  /** 拉取最近 N 个交易日的 1 分钟数据（按市场路由） */
  const fetchMinuteRows = async (
    market: MarketType,
    symbol: string,
    days: number
  ): Promise<MinuteRow[]> => {
    if (market === 'HK' || market === 'US') {
      const rows =
        market === 'HK'
          ? await sdk.kline.hkMinute(symbol, { period: '1', ndays: days })
          : await sdk.kline.usMinute(symbol, { period: '1', ndays: days });
      return rows.map((r) => ({
        time: 'time' in r ? r.time : '',
        close: r.close,
        volume: r.volume,
        amount: r.amount,
      }));
    }

    // A 股 cnMinute 无 ndays 参数：取一段日期窗口再截取（14 天足以覆盖长假）
    const endDate = new Date();
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - (days === 1 ? 5 : 14));
    const rows = await sdk.kline.cnMinute(symbol, {
      period: '1',
      startDate: formatDate(startDate),
      endDate: formatDate(endDate),
    });
    return rows.map((r) => ({
      time: 'time' in r ? r.time : '',
      close: r.close,
      volume: r.volume,
      amount: r.amount,
    }));
  };

  return {
    getKline: async (params) => {
      const { symbol, market, period, adjust } = params;
      // 注意：'' 是合法的复权类型（不复权），不能用 || 兜底
      const safeAdjust = adjust ?? 'qfq';

      // 分钟 K 线（按市场路由）
      if (['1', '5', '15', '30', '60'].includes(period)) {
        const options = {
          period: period as '1' | '5' | '15' | '30' | '60',
          adjust: safeAdjust,
        };
        const result =
          market === 'HK'
            ? await sdk.kline.hkMinute(symbol, options)
            : market === 'US'
              ? await sdk.kline.usMinute(symbol, options)
              : await sdk.kline.cnMinute(symbol, options);

        let mappedData = result.map((item) => ({
          date: 'time' in item ? item.time : '',
          open: item.open,
          close: item.close,
          high: item.high,
          low: item.low,
          volume: item.volume,
          amount: item.amount,
          changePercent: 'changePercent' in item ? item.changePercent : undefined,
          change: 'change' in item ? item.change : undefined,
          amplitude: 'amplitude' in item ? item.amplitude : undefined,
          turnoverRate: 'turnoverRate' in item ? item.turnoverRate : undefined,
        }));

        // 1分钟K线只保留最近一个交易日
        if (period === '1' && mappedData.length > 0) {
          const lastDate = mappedData[mappedData.length - 1]!.date.split(' ')[0];
          mappedData = mappedData.filter((d) => d.date.startsWith(lastDate!));
        }

        return mappedData;
      }

      // 日/周/月 K 线
      const klinePeriod =
        period === 'weekly' || period === 'monthly' ? period : ('daily' as const);
      const options = { period: klinePeriod, adjust: safeAdjust };

      switch (market) {
        case 'HK':
          return sdk.kline.hk(symbol, options);
        case 'US':
          return sdk.kline.us(symbol, options);
        default:
          return sdk.kline.cn(symbol, options);
      }
    },
    getTimeline: async (params) => {
      const { symbol, market } = params;
      const mode: TimelinePeriod = params.period ?? 'timeline';

      // A 股单日分时：quotes.timeline 自带昨收，最轻量
      if (mode === 'timeline' && market === 'A') {
        const response = await sdk.quotes.timeline(symbol);
        const prevClose = response.preClose;
        return {
          data: response.data,
          prevClose: typeof prevClose === 'number' && prevClose > 0 ? prevClose : null,
        };
      }

      // 其余组合（五日分时 / 港美股分时）：1 分钟数据聚合 + 日 K 推导昨收
      const days = mode === 'timeline5' ? 5 : 1;
      const rows = keepLastTradingDays(await fetchMinuteRows(market, symbol, days), days);
      const data = aggregateMinuteToTimeline(rows);
      const prevClose = await getPrevCloseBefore(
        market,
        symbol,
        data[0]?.time.slice(0, 10) ?? ''
      );
      return { data, prevClose };
    },
  };
}

function buildKlineCacheKey(params: {
  scope: string;
  symbol: string;
  market: MarketType;
  period: PeriodType;
  adjust: AdjustType;
}) {
  return DataCache.buildKey(params);
}

function buildTimelineCacheKey(params: {
  scope: string;
  symbol: string;
  market: MarketType;
  type: TimelinePeriod;
}) {
  return DataCache.buildKey(params);
}

/**
 * 为 K 线数据添加技术指标
 */
function addIndicators(
  data: KlineData[],
  indicators: IndicatorType[],
  options: IndicatorOptions = {}
): KlineWithIndicators[] {
  if (data.length === 0) return [];

  const closes = data.map((d) => d.close);
  const ohlcv = data.map((d) => ({
    open: d.open,
    high: d.high,
    low: d.low,
    close: d.close,
    volume: d.volume,
  }));

  // 计算各指标
  const maResult = indicators.includes('ma') ? calcMA(closes, options.ma ?? {}) : null;
  const macdResult = indicators.includes('macd') ? calcMACD(closes, options.macd ?? {}) : null;
  const bollResult = indicators.includes('boll') ? calcBOLL(closes, options.boll ?? {}) : null;
  const kdjResult = indicators.includes('kdj') ? calcKDJ(ohlcv, options.kdj ?? {}) : null;
  const rsiResult = indicators.includes('rsi') ? calcRSI(closes, options.rsi ?? {}) : null;
  const wrResult = indicators.includes('wr') ? calcWR(ohlcv, options.wr ?? {}) : null;
  const biasResult = indicators.includes('bias') ? calcBIAS(closes, options.bias ?? {}) : null;
  const cciResult = indicators.includes('cci') ? calcCCI(ohlcv, options.cci ?? {}) : null;
  const atrResult = indicators.includes('atr') ? calcATR(ohlcv, options.atr ?? {}) : null;
  const obvResult = indicators.includes('obv') ? calcOBV(ohlcv, options.obv ?? {}) : null;
  const rocResult = indicators.includes('roc') ? calcROC(closes, options.roc ?? {}) : null;
  const dmiResult = indicators.includes('dmi') ? calcDMI(ohlcv, options.dmi ?? {}) : null;
  const sarResult = indicators.includes('sar') ? calcSAR(ohlcv, options.sar ?? {}) : null;
  const kcResult = indicators.includes('kc') ? calcKC(ohlcv, options.kc ?? {}) : null;

  // 合并结果
  return data.map((item, i) => ({
    ...item,
    ma: maResult?.[i],
    macd: macdResult?.[i],
    boll: bollResult?.[i],
    kdj: kdjResult?.[i],
    rsi: rsiResult?.[i],
    wr: wrResult?.[i],
    bias: biasResult?.[i],
    cci: cciResult?.[i],
    atr: atrResult?.[i],
    obv: obvResult?.[i],
    roc: rocResult?.[i],
    dmi: dmiResult?.[i],
    sar: sarResult?.[i],
    kc: kcResult?.[i],
  }));
}

/**
 * K 线数据获取 Hook
 */
export function useKlineData(params: UseKlineDataParams): UseKlineDataResult {
  const {
    symbol,
    market,
    period,
    adjust,
    dataProvider,
    sdkOptions,
    requestOptions,
    indicatorOptions,
    indicators = ['ma', 'volume', 'macd'],
  } = params;

  // rawData 与其所属请求 key 一起存储：渲染时按当前 key 过滤，
  // 参数切换的瞬间（清空发生在防抖后的 loadData 里）就不会把上一个
  // 股票/周期的旧数据当成当前数据暴露出去
  const [rawState, setRawState] = useState(EMPTY_KLINE_STATE);
  const [timelineState, setTimelineState] = useState(EMPTY_TIMELINE_STATE);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [hasMore, setHasMore] = useState(true);
  const [error, setError] = useState<Error | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const providerRef = useRef<KLineDataProvider | null>(null);
  const requestIdRef = useRef(0);
  // 上一次 loadData 的请求 key：仅在 key 变化时清空旧数据（同 key 刷新保留旧图直至新数据到达）
  const lastLoadKeyRef = useRef('');

  // 仅依赖原始字段而非整个 requestOptions 对象，避免内联 `requestOptions={{}}` 反复重置 debounce
  const debounceMs = requestOptions?.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const abortOnChange = requestOptions?.abortOnChange !== false;
  const useDedupe = requestOptions?.dedupe !== false;

  // sdkOptions 用内容指纹参与依赖，容忍消费者内联字面量；最新对象经 ref 提供给构造
  const sdkOptionsKey = JSON.stringify(sdkOptions ?? null);
  const sdkOptionsRef = useRef(sdkOptions);
  useEffect(() => {
    sdkOptionsRef.current = sdkOptions;
  });
  useEffect(() => {
    // dataProvider / sdkOptions 内容变化时，重建默认 provider
    if (!dataProvider) {
      providerRef.current = null;
    }
  }, [dataProvider, sdkOptionsKey]);

  // loadMore 每次请求条数（用 ref 持有，避免内联 requestOptions 触发重建）
  const loadMoreLimitRef = useRef(requestOptions?.loadMoreLimit ?? LOAD_MORE_LIMIT);
  useEffect(() => {
    loadMoreLimitRef.current = requestOptions?.loadMoreLimit ?? LOAD_MORE_LIMIT;
  }, [requestOptions?.loadMoreLimit]);

  // 获取或创建 provider
  const getProvider = useCallback(() => {
    if (dataProvider) return dataProvider;
    if (!providerRef.current) {
      providerRef.current = createDefaultProvider(sdkOptionsRef.current);
    }
    return providerRef.current;
    // sdkOptionsKey：上方 reset effect 在指纹变化时已清空 providerRef，此回调需随之刷新身份
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dataProvider, sdkOptionsKey]);

  // 加载数据
  const loadData = useCallback(async () => {
    const scope = getProviderScope(dataProvider, sdkOptionsKey);
    const klineCacheKey = buildKlineCacheKey({ scope, symbol, market, period, adjust });

    // 仅在请求 key 变化时清空旧数据：避免切换参数时残留上一只股票/周期的图，
    // 同时保证同 key 的 refresh / 自动刷新在等待期间保留旧图（原地更新，不白屏）
    if (lastLoadKeyRef.current !== klineCacheKey) {
      const isFirstLoad = lastLoadKeyRef.current === '';
      lastLoadKeyRef.current = klineCacheKey;
      if (!isFirstLoad) {
        setRawState(EMPTY_KLINE_STATE);
        setTimelineState(EMPTY_TIMELINE_STATE);
        setHasMore(true);
      }
    }

    // 取消之前的请求
    if (abortOnChange && abortControllerRef.current) {
      abortControllerRef.current.abort();
    }

    const controller = new AbortController();
    const requestId = ++requestIdRef.current;
    abortControllerRef.current = controller;
    const isActiveRequest = () => requestId === requestIdRef.current && !controller.signal.aborted;

    setLoading(true);
    setError(null);

    try {
      const provider = getProvider();
      const ttl = getTTLByPeriod(period);

      // ---- 分时周期：统一走 getTimeline（未实现时回退 getKline + 本地聚合）----
      if (isTimelinePeriod(period)) {
        const timelineCacheKey = buildTimelineCacheKey({ scope, symbol, market, type: period });

        let result = useDedupe ? timelineCache.get(timelineCacheKey) : undefined;
        const fromCache = !!result;

        if (!result) {
          const pending = useDedupe ? pendingTimelineRequests.get(timelineCacheKey) : undefined;
          if (pending) {
            try {
              result = await pending;
            } catch {
              // 共享的在途请求失败/被发起方中止 → 下方自行重发
            }
          }
        }

        if (!result) {
          const request = provider.getTimeline
            ? Promise.resolve(
                provider.getTimeline({ symbol, market, period }, controller.signal)
              ).then(normalizeTimelineResult)
            : // 兼容未实现 getTimeline 的自定义 provider：退回 getKline 分钟数据本地聚合
              Promise.resolve(
                provider.getKline({ symbol, market, period, adjust }, controller.signal)
              ).then((rows) => ({
                data: aggregateMinuteToTimeline(
                  rows.map((r) => ({
                    time: r.date,
                    close: r.close,
                    volume: r.volume,
                    amount: r.amount,
                  }))
                ),
                prevClose: null,
              }));

          pendingTimelineRequests.set(timelineCacheKey, request);
          try {
            result = await request;
          } finally {
            pendingTimelineRequests.delete(timelineCacheKey);
          }
        }

        if (!isActiveRequest() || !result) return;
        // 命中缓存时不重写时间戳（否则 TTL 变成滑动窗口，数据永不过期）
        if (!fromCache) {
          timelineCache.set(timelineCacheKey, result, ttl);
        }
        setTimelineState({
          key: timelineCacheKey,
          data: result.data,
          prevClose: result.prevClose ?? null,
        });
        return;
      }

      // ---- K 线周期 ----
      let klineData = useDedupe ? klineCache.get(klineCacheKey) : undefined;
      const fromCache = !!klineData;

      if (!klineData) {
        const pending = useDedupe ? pendingKlineRequests.get(klineCacheKey) : undefined;
        if (pending) {
          try {
            klineData = await pending;
          } catch {
            // 共享的在途请求失败/被发起方中止 → 下方自行重发
          }
        }
      }

      if (!klineData) {
        const request = provider.getKline({ symbol, market, period, adjust }, controller.signal);
        pendingKlineRequests.set(klineCacheKey, request);
        try {
          klineData = await request;
        } finally {
          pendingKlineRequests.delete(klineCacheKey);
        }
      }

      if (!isActiveRequest() || !klineData) return;

      // 命中缓存时不重写时间戳（否则 TTL 变成滑动窗口，数据永不过期）
      if (!fromCache) {
        klineCache.set(klineCacheKey, klineData, ttl);
      }
      setRawState({ key: klineCacheKey, data: klineData });
    } catch (err) {
      if ((err as Error).name === 'AbortError') return;
      if (!isActiveRequest()) return;
      setError(err as Error);
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [symbol, market, period, adjust, dataProvider, sdkOptionsKey, getProvider, abortOnChange, useDedupe]);

  // 刷新方法：使当前 key 的缓存与在途去重请求全部失效后重新拉取
  const refresh = useCallback(async () => {
    const scope = getProviderScope(dataProvider, sdkOptionsKey);
    const klineCacheKey = buildKlineCacheKey({ scope, symbol, market, period, adjust });
    klineCache.delete(klineCacheKey);
    pendingKlineRequests.delete(klineCacheKey);

    if (isTimelinePeriod(period)) {
      const timelineCacheKey = buildTimelineCacheKey({ scope, symbol, market, type: period });
      timelineCache.delete(timelineCacheKey);
      pendingTimelineRequests.delete(timelineCacheKey);
    }
    setHasMore(true);

    await loadData();
  }, [symbol, market, period, adjust, dataProvider, sdkOptionsKey, loadData]);

  // 监听参数变化 - 直接监听核心参数，避免 useCallback 依赖问题
  useEffect(() => {
    // 防抖处理（默认启用 150ms 防抖，减少快速切换时的请求）
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
    }

    debounceTimerRef.current = setTimeout(loadData, debounceMs);

    return () => {
      if (debounceTimerRef.current) {
        clearTimeout(debounceTimerRef.current);
      }
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, [symbol, market, period, adjust, loadData, debounceMs]);

  // 当前参数对应的请求 key；rawState 按它过滤，陈旧数据不外泄
  const currentKlineKey = buildKlineCacheKey({
    scope: getProviderScope(dataProvider, sdkOptionsKey),
    symbol,
    market,
    period,
    adjust,
  });
  const rawData = rawState.key === currentKlineKey ? rawState.data : EMPTY_KLINE_STATE.data;

  // 加载更多历史数据（向左滚动到头触发）
  // 注意：内置默认 provider 不支持 cursor/limit 分页，loadMore 仅在自定义 dataProvider
  // 实现了基于 cursor 的历史分页时才会真正拉到更多数据。
  const loadMore = useCallback(async () => {
    if (loadingMore || !hasMore) return;
    if (rawData.length === 0) return;
    const isKline = ['daily', 'weekly', 'monthly'].includes(period);
    if (!isKline) return;

    // 快照请求代际：期间发生任何 loadData/refresh 都会使本次结果作废
    const requestSnapshot = requestIdRef.current;

    setLoadingMore(true);
    try {
      const provider = getProvider();
      const earliestDate = rawData[0]?.date;
      if (!earliestDate) return;

      // 透传当前 load 代际的 signal：参数切换/刷新中止时，分页请求一并中止
      const olderData = await provider.getKline(
        {
          symbol,
          market,
          period,
          adjust,
          cursor: earliestDate,
          limit: loadMoreLimitRef.current,
        },
        abortControllerRef.current?.signal
      );

      // 期间发生了新的 loadData / refresh（含参数切换），丢弃过期结果
      if (requestIdRef.current !== requestSnapshot) return;

      // 仅保留严格早于当前最早日期的数据，并按日期去重（防 provider 返回重叠页）
      const seen = new Set<string>();
      const filtered = olderData.filter((d) => {
        if (!(d.date < earliestDate) || seen.has(d.date)) return false;
        seen.add(d.date);
        return true;
      });

      if (filtered.length === 0) {
        setHasMore(false);
        return;
      }

      // 分页接口常见 newest-first 返回：统一按日期升序后再拼接，
      // 保证 x 轴单调（对 provider 的返回顺序保持宽容契约）
      filtered.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

      const merged = [...filtered, ...rawData];
      klineCache.set(currentKlineKey, merged, getTTLByPeriod(period));
      setRawState({ key: currentKlineKey, data: merged });
    } catch {
      // 加载更多失败不阻塞主视图，静默忽略（仓库约定不使用 console.*）
    } finally {
      setLoadingMore(false);
    }
  }, [loadingMore, hasMore, rawData, period, symbol, market, adjust, currentKlineKey, getProvider]);

  // 用内容指纹做 memo key，避免上层内联传 indicators / indicatorOptions 时反复重算
  const indicatorsKey = indicators.join('|');
  const indicatorOptionsKey = useMemo(
    () => JSON.stringify(indicatorOptions ?? {}),
    [indicatorOptions]
  );

  const data = useMemo(
    () => addIndicators(rawData, indicators, indicatorOptions),
    // memo 用内容指纹做 key（而非数组/对象引用本身），避免上层内联 props 触发重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rawData, indicatorsKey, indicatorOptionsKey]
  );

  const activeTimelineKey = isTimelinePeriod(period)
    ? buildTimelineCacheKey({
        scope: getProviderScope(dataProvider, sdkOptionsKey),
        symbol,
        market,
        type: period,
      })
    : '';
  const isTimelineActive = timelineState.key === activeTimelineKey;
  const timelineData = isTimelineActive ? timelineState.data : [];
  const prevClose = isTimelineActive ? timelineState.prevClose : null;

  return { data, timelineData, prevClose, loading, loadingMore, error, hasMore, refresh, loadMore };
}
