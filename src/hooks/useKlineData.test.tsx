import { act, renderHook, waitFor } from '@testing-library/react';
import type { KlineData, KLineDataProvider, SDKOptions } from '@/types';
import { sampleKlineData, sampleTimelineData } from '@/test/fixtures';

const { stockSdkConstructor } = vi.hoisted(() => ({
  stockSdkConstructor: vi.fn(),
}));

vi.mock('stock-sdk', () => ({
  StockSDK: stockSdkConstructor,
}));

import { useKlineData, aggregateMinuteToTimeline, keepLastTradingDays } from './useKlineData';

/** 构造 stock-sdk v2 形态的 mock 实例（K 线走 sdk.kline.*，分时走 sdk.quotes.timeline） */
function mockSdk(overrides: Record<string, unknown> = {}) {
  return {
    kline: {
      cn: vi.fn().mockResolvedValue(sampleKlineData),
      hk: vi.fn().mockResolvedValue(sampleKlineData),
      us: vi.fn().mockResolvedValue(sampleKlineData),
      cnMinute: vi.fn().mockResolvedValue(sampleKlineData),
      hkMinute: vi.fn().mockResolvedValue([]),
      usMinute: vi.fn().mockResolvedValue([]),
      ...(overrides.kline as object),
    },
    quotes: {
      timeline: vi.fn().mockResolvedValue({
        date: '2024-01-05',
        preClose: 10,
        data: sampleTimelineData,
      }),
      ...(overrides.quotes as object),
    },
  };
}

/** 取最近一次构造出的 SDK mock 实例 */
function lastSdkInstance() {
  const results = stockSdkConstructor.mock.results;
  return results[results.length - 1]?.value as ReturnType<typeof mockSdk>;
}

describe('useKlineData', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stockSdkConstructor.mockImplementation(() => mockSdk());
  });

  it('reuses cached kline data and invalidates cache on refresh', async () => {
    const symbol = 'cache-case';
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };

    const first = renderHook(() =>
      useKlineData({
        symbol,
        market: 'A',
        period: 'daily',
        adjust: 'qfq',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );

    await waitFor(() => {
      expect(first.result.current.data).toHaveLength(sampleKlineData.length);
    });

    expect(provider.getKline).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderHook(() =>
      useKlineData({
        symbol,
        market: 'A',
        period: 'daily',
        adjust: 'qfq',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );

    await waitFor(() => {
      expect(second.result.current.data).toHaveLength(sampleKlineData.length);
    });

    expect(provider.getKline).toHaveBeenCalledTimes(1);

    await act(async () => {
      await second.result.current.refresh();
    });

    expect(provider.getKline).toHaveBeenCalledTimes(2);
  });

  it('clears stale timeline data when leaving timeline mode', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
      getTimeline: vi.fn().mockResolvedValue({ data: sampleTimelineData, prevClose: 9.8 }),
    };

    const { result, rerender } = renderHook(
      ({ period }: { period: 'timeline' | 'daily' }) =>
        useKlineData({
          symbol: 'timeline-case',
          market: 'A',
          period,
          adjust: 'qfq',
          dataProvider: provider,
          requestOptions: { debounceMs: 0 },
        }),
      {
        initialProps: { period: 'timeline' as 'timeline' | 'daily' },
      }
    );

    await waitFor(() => {
      expect(result.current.timelineData).toHaveLength(sampleTimelineData.length);
    });

    expect(result.current.prevClose).toBe(9.8);

    rerender({ period: 'daily' as 'timeline' | 'daily' });

    await waitFor(() => {
      expect(result.current.timelineData).toHaveLength(0);
    });
    expect(result.current.prevClose).toBeNull();
  });

  it('accepts a legacy getTimeline that returns a bare TimelineData[] (back-compat)', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
      // 旧契约：直接返回数组，没有 prevClose
      getTimeline: vi.fn().mockResolvedValue(sampleTimelineData),
    };

    const { result } = renderHook(() =>
      useKlineData({
        symbol: 'legacy-timeline-case',
        market: 'A',
        period: 'timeline',
        adjust: 'qfq',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );

    await waitFor(() => {
      expect(result.current.timelineData).toHaveLength(sampleTimelineData.length);
    });
    // 数组形态没有昨收，归一后为 null，但分时数据照常可用
    expect(result.current.prevClose).toBeNull();
  });

  it('recreates the default provider when sdkOptions change', async () => {
    const initialOptions: SDKOptions = { baseUrl: '/qt' };
    const nextOptions: SDKOptions = { baseUrl: '/qt-v2' };

    const { rerender } = renderHook(
      ({ sdkOptions }) =>
        useKlineData({
          symbol: 'sdk-case',
          market: 'A',
          period: 'daily',
          adjust: 'qfq',
          sdkOptions,
          requestOptions: { debounceMs: 0, dedupe: false },
        }),
      {
        initialProps: { sdkOptions: initialOptions },
      }
    );

    await waitFor(() => {
      expect(stockSdkConstructor).toHaveBeenCalledWith(initialOptions);
    });

    rerender({ sdkOptions: nextOptions });

    await waitFor(() => {
      expect(stockSdkConstructor).toHaveBeenCalledWith(nextOptions);
    });
  });

  it("passes through adjust '' (不复权) to custom provider and built-in sdk without || fallback", async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };
    renderHook(() =>
      useKlineData({
        symbol: 'adjust-case',
        market: 'A',
        period: 'daily',
        adjust: '',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );
    await waitFor(() => {
      expect(provider.getKline).toHaveBeenCalledWith(
        expect.objectContaining({ adjust: '' }),
        expect.anything()
      );
    });

    // 内置数据源同样透传 ''
    renderHook(() =>
      useKlineData({
        symbol: 'adjust-sdk-case',
        market: 'A',
        period: 'daily',
        adjust: '',
        requestOptions: { debounceMs: 0, dedupe: false },
      })
    );
    await waitFor(() => {
      const sdk = lastSdkInstance();
      expect(sdk.kline.cn).toHaveBeenCalledWith('adjust-sdk-case', {
        period: 'daily',
        adjust: '',
      });
    });
  });

  it('keeps previous data during same-key refresh (no blank flash) until new data arrives', async () => {
    let resolveSecond!: (v: KlineData[]) => void;
    const getKline = vi
      .fn()
      .mockReturnValueOnce(Promise.resolve(sampleKlineData))
      .mockReturnValueOnce(new Promise<KlineData[]>((res) => (resolveSecond = res)));
    const provider: KLineDataProvider = { getKline };

    const { result } = renderHook(() =>
      useKlineData({
        symbol: 'stay-case',
        market: 'A',
        period: 'daily',
        adjust: 'qfq',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );
    await waitFor(() => expect(result.current.data).toHaveLength(sampleKlineData.length));

    act(() => {
      void result.current.refresh();
    });
    await waitFor(() => expect(result.current.loading).toBe(true));
    // 刷新等待期间：旧数据保留，不清空白屏
    expect(result.current.data).toHaveLength(sampleKlineData.length);

    await act(async () => {
      resolveSecond(sampleKlineData.slice(0, 3));
    });
    await waitFor(() => expect(result.current.data).toHaveLength(3));
  });

  it('refresh bypasses a shared in-flight request instead of reusing stale pending data', async () => {
    let resolveFirst!: (v: KlineData[]) => void;
    const getKline = vi
      .fn()
      .mockImplementationOnce(() => new Promise<KlineData[]>((res) => (resolveFirst = res)))
      .mockResolvedValue(sampleKlineData);
    const provider: KLineDataProvider = { getKline };
    const common = {
      market: 'A' as const,
      period: 'daily' as const,
      adjust: 'qfq' as const,
      dataProvider: provider,
      requestOptions: { debounceMs: 0 },
    };

    const a = renderHook(() => useKlineData({ symbol: 'pending-case', ...common }));
    await waitFor(() => expect(getKline).toHaveBeenCalledTimes(1));

    // B 复用 A 的在途请求（去重生效，不新发请求）
    const b = renderHook(() => useKlineData({ symbol: 'pending-case', ...common }));
    await waitFor(() => expect(b.result.current.loading).toBe(true));
    expect(getKline).toHaveBeenCalledTimes(1);

    // B 主动刷新：必须绕过在途的旧请求，真正重新拉取
    await act(async () => {
      await b.result.current.refresh();
    });
    expect(getKline).toHaveBeenCalledTimes(2);
    expect(b.result.current.data).toHaveLength(sampleKlineData.length);

    resolveFirst(sampleKlineData);
    a.unmount();
    b.unmount();
  });

  it('expires the cache by absolute TTL (cache hit must not re-stamp the timestamp)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const provider: KLineDataProvider = {
        getKline: vi.fn().mockResolvedValue(sampleKlineData),
      };
      const opts = {
        symbol: 'ttl-case',
        market: 'A' as const,
        period: 'daily' as const,
        adjust: 'qfq' as const,
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      };

      const h1 = renderHook(() => useKlineData(opts));
      await waitFor(() => expect(h1.result.current.data).toHaveLength(sampleKlineData.length));
      expect(provider.getKline).toHaveBeenCalledTimes(1);
      h1.unmount();

      // +6 分钟：日线 TTL(10 分钟)内 → 命中缓存
      vi.setSystemTime(Date.now() + 6 * 60 * 1000);
      const h2 = renderHook(() => useKlineData(opts));
      await waitFor(() => expect(h2.result.current.data).toHaveLength(sampleKlineData.length));
      expect(provider.getKline).toHaveBeenCalledTimes(1);
      h2.unmount();

      // 再 +5 分钟：距首次写入 11 分钟 > TTL → 必须重新拉取
      // （若命中时错误地续期时间戳，这里会仍然命中缓存而失败）
      vi.setSystemTime(Date.now() + 5 * 60 * 1000);
      const h3 = renderHook(() => useKlineData(opts));
      await waitFor(() => expect(provider.getKline).toHaveBeenCalledTimes(2));
      h3.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not share cache between different provider objects (provider-scoped keys)', async () => {
    const p1: KLineDataProvider = { getKline: vi.fn().mockResolvedValue(sampleKlineData) };
    const p2: KLineDataProvider = { getKline: vi.fn().mockResolvedValue(sampleKlineData) };
    const common = {
      symbol: 'scope-case',
      market: 'A' as const,
      period: 'daily' as const,
      adjust: 'qfq' as const,
      requestOptions: { debounceMs: 0 },
    };

    const a = renderHook(() => useKlineData({ ...common, dataProvider: p1 }));
    await waitFor(() => expect(p1.getKline).toHaveBeenCalledTimes(1));
    a.unmount();

    const b = renderHook(() => useKlineData({ ...common, dataProvider: p2 }));
    await waitFor(() => expect(p2.getKline).toHaveBeenCalledTimes(1));
    b.unmount();
  });

  it('routes HK minute klines through sdk.kline.hkMinute (not the CN endpoint)', async () => {
    const hkMinute = vi.fn().mockResolvedValue([
      { time: '2024-01-05 10:00', open: 1, close: 2, high: 3, low: 0, volume: 10, amount: 20 },
    ]);
    stockSdkConstructor.mockImplementation(() => mockSdk({ kline: { hkMinute } }));

    const { result } = renderHook(() =>
      useKlineData({
        symbol: '00700',
        market: 'HK',
        period: '5',
        adjust: 'qfq',
        requestOptions: { debounceMs: 0, dedupe: false },
      })
    );

    await waitFor(() => expect(result.current.data).toHaveLength(1));
    expect(hkMinute).toHaveBeenCalledWith('00700', { period: '5', adjust: 'qfq' });
    const sdk = lastSdkInstance();
    expect(sdk.kline.cnMinute).not.toHaveBeenCalled();
    expect(result.current.data[0]!.date).toBe('2024-01-05 10:00');
  });

  it('serves HK five-day timeline via hkMinute(ndays:5) and derives prevClose from daily kline', async () => {
    const hkMinute = vi.fn().mockResolvedValue([
      { time: '2024-01-04 09:30', close: 10, volume: 100, amount: 1000 },
      { time: '2024-01-04 09:31', close: 11, volume: 100, amount: 1100 },
      { time: '2024-01-05 09:30', close: 12, volume: 100, amount: 1200 },
    ]);
    const hk = vi.fn().mockResolvedValue([
      { date: '2024-01-03', close: 9.5 },
      { date: '2024-01-04', close: 11 },
    ]);
    stockSdkConstructor.mockImplementation(() => mockSdk({ kline: { hkMinute, hk } }));

    const { result } = renderHook(() =>
      useKlineData({
        symbol: '00700',
        market: 'HK',
        period: 'timeline5',
        adjust: 'qfq',
        requestOptions: { debounceMs: 0, dedupe: false },
      })
    );

    await waitFor(() => expect(result.current.timelineData).toHaveLength(3));
    expect(hkMinute).toHaveBeenCalledWith('00700', { period: '1', ndays: 5 });
    // 昨收 = 窗口首日(01-04)之前最近交易日(01-03)的不复权收盘
    expect(hk).toHaveBeenCalledWith('00700', { period: 'daily', adjust: '' });
    expect(result.current.prevClose).toBe(9.5);
    // VWAP 均价按交易日重置：次日首条 avgPrice = 1200/100
    expect(result.current.timelineData[2]!.avgPrice).toBe(12);
  });

  it('falls back to getKline + local aggregation for custom providers without getTimeline', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue([
        { date: '2024-01-04 09:30', open: 10, close: 10, high: 10, low: 10, volume: 100, amount: 1000 },
        { date: '2024-01-05 09:30', open: 12, close: 12, high: 12, low: 12, volume: 100, amount: 1200 },
      ]),
    };

    const { result } = renderHook(() =>
      useKlineData({
        symbol: 'legacy-t5-case',
        market: 'A',
        period: 'timeline5',
        adjust: 'qfq',
        dataProvider: provider,
        requestOptions: { debounceMs: 0 },
      })
    );

    await waitFor(() => expect(result.current.timelineData).toHaveLength(2));
    expect(provider.getKline).toHaveBeenCalledWith(
      expect.objectContaining({ period: 'timeline5' }),
      expect.anything()
    );
    expect(result.current.prevClose).toBeNull();
    expect(result.current.timelineData[1]!.avgPrice).toBe(12);
  });
});

describe('aggregateMinuteToTimeline / keepLastTradingDays', () => {
  it('resets cumulative volume/amount (VWAP) at each trading-day boundary', () => {
    const rows = [
      { time: '2024-01-04 09:30', close: 10, volume: 100, amount: 1000 },
      { time: '2024-01-04 09:31', close: 20, volume: 100, amount: 3000 },
      { time: '2024-01-05 09:30', close: 30, volume: 50, amount: 1500 },
    ];
    const out = aggregateMinuteToTimeline(rows);
    expect(out).toHaveLength(3);
    expect(out[1]).toMatchObject({ volume: 200, amount: 4000, avgPrice: 20 });
    // 新交易日：累计量清零重算
    expect(out[2]).toMatchObject({ volume: 50, amount: 1500, avgPrice: 30 });
  });

  it('keepLastTradingDays keeps only the trailing N distinct days', () => {
    const rows = ['01', '02', '03', '04', '05', '06'].flatMap((d) => [
      { time: `2024-01-${d} 09:30` },
      { time: `2024-01-${d} 09:31` },
    ]);
    const kept = keepLastTradingDays(rows, 5);
    expect(kept).toHaveLength(10);
    expect(kept[0]!.time.startsWith('2024-01-02')).toBe(true);
  });
});
