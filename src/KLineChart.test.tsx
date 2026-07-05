import { createRef } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { KLineChartRef, KLineDataProvider } from '@/types';
import { sampleKlineData } from '@/test/fixtures';

let zoomState = { start: 70, end: 100 };
const setOptionMock = vi.fn((option: unknown) => {
  const nextOption = option as {
    dataZoom?: Array<{ id?: string; start?: number; end?: number }>;
  };

  const nextZoom =
    nextOption.dataZoom?.find((item) => item.id === 'kline-zoom-inside') ??
    nextOption.dataZoom?.[0];

  if (nextZoom?.start !== undefined && nextZoom.end !== undefined) {
    zoomState = { start: nextZoom.start, end: nextZoom.end };
  }
});
const getDataURLMock = vi.fn(() => 'data:image/png;base64,fake');
const eventHandlers = new Map<string, (params: unknown) => void>();
const getInstanceMock = vi.fn(() => ({
  getOption: () => ({
    dataZoom: [
      { id: 'kline-zoom-inside', ...zoomState },
      { id: 'kline-zoom-slider', ...zoomState },
    ],
  }),
}));

vi.mock('@/hooks', async () => {
  const React = await import('react');
  const actual = await vi.importActual<typeof import('@/hooks')>('@/hooks');

  return {
    ...actual,
    useEcharts: () => ({
      chartRef: React.useRef<HTMLDivElement | null>(null),
      setOption: setOptionMock,
      resize: vi.fn(),
      dispose: vi.fn(),
      getInstance: getInstanceMock,
      getDataURL: getDataURLMock,
      bindEvent: (eventName: string, handler: (params: unknown) => void) => {
        eventHandlers.set(eventName, handler);
        return () => {
          eventHandlers.delete(eventName);
        };
      },
    }),
  };
});

import { KLineChart } from './KLineChart';

describe('KLineChart', () => {
  beforeEach(() => {
    zoomState = { start: 70, end: 100 };
    setOptionMock.mockClear();
    getDataURLMock.mockClear();
    getInstanceMock.mockClear();
    eventHandlers.clear();
  });

  it('keeps period controlled until the prop changes', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };
    const onPeriodChange = vi.fn();
    const { rerender } = render(
      <KLineChart
        symbol="controlled-case"
        period="daily"
        onPeriodChange={onPeriodChange}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );

    await waitFor(() => {
      expect(provider.getKline).toHaveBeenCalledWith(
        expect.objectContaining({ period: 'daily' }),
        expect.any(AbortSignal)
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '周K' }));
    expect(onPeriodChange).toHaveBeenCalledWith('weekly');

    await waitFor(() => {
      expect(provider.getKline).toHaveBeenCalledTimes(1);
    });

    rerender(
      <KLineChart
        symbol="controlled-case"
        period="weekly"
        onPeriodChange={onPeriodChange}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );

    await waitFor(() => {
      expect(provider.getKline).toHaveBeenCalledWith(
        expect.objectContaining({ period: 'weekly' }),
        expect.any(AbortSignal)
      );
    });
  });

  it('supports pane labels, visible range tracking, and ref-based exports', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };
    const onVisibleRangeChange = vi.fn();
    const ref = createRef<KLineChartRef>();

    render(
      <KLineChart
        ref={ref}
        symbol="pane-case"
        theme="dark"
        indicators={['ma', 'macd', 'rsi']}
        panes={[
          { id: 'main', height: '65%', indicators: ['ma'] },
          { id: 'sub_combo', height: '20%', indicators: ['macd', 'rsi'] },
        ]}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
        onVisibleRangeChange={onVisibleRangeChange}
      />
    );

    await waitFor(() => {
      expect(screen.getByText('MACD / RSI')).toBeInTheDocument();
    });

    act(() => {
      ref.current?.zoomTo(10, 90);
    });

    await waitFor(() => {
      expect(ref.current?.getVisibleRange()).toEqual({ start: 10, end: 90 });
    });

    act(() => {
      zoomState = { start: 15, end: 75 };
      eventHandlers.get('datazoom')?.({});
    });

    await waitFor(() => {
      expect(ref.current?.getVisibleRange()).toEqual({ start: 15, end: 75 });
      expect(onVisibleRangeChange).toHaveBeenCalledWith({ start: 15, end: 75 });
    });

    expect(ref.current?.getEchartsInstance()).not.toBeNull();
    expect(ref.current?.exportImage('png')).toBe('data:image/png;base64,fake');
    expect(getDataURLMock).toHaveBeenCalledWith({
      type: 'png',
      backgroundColor: '#1a1a1a',
    });
  });

  it('applies the visibleCount-based initial zoom on cold (async) load', async () => {
    let resolveKline!: (v: typeof sampleKlineData) => void;
    const provider: KLineDataProvider = {
      getKline: vi.fn(() => new Promise<typeof sampleKlineData>((res) => (resolveKline = res))),
    };

    render(
      <KLineChart
        symbol="cold-case"
        visibleCount={2}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );

    await waitFor(() => expect(provider.getKline).toHaveBeenCalled());
    await act(async () => {
      resolveKline(sampleKlineData);
    });

    // 冷加载（loading 空渲染先行）后，初始窗口必须按 visibleCount 计算：
    // start = 100 - (2/5)*100 = 60（回归：曾被 loading 渲染提前消费 zoomKey 顶成全量视图）
    await waitFor(() => {
      const zoomCalls = setOptionMock.mock.calls
        .map((c) => c[0] as { dataZoom?: Array<{ id?: string; start?: number; end?: number }> })
        .filter((o) => Array.isArray(o?.dataZoom) && o.dataZoom.length > 0);
      const last = zoomCalls[zoomCalls.length - 1]!;
      const inside = last.dataZoom!.find((z) => z.id === 'kline-zoom-inside');
      expect(inside?.start).toBe(60);
      expect(inside?.end).toBe(100);
    });
  });

  it('re-seeds the initial zoom from the NEW symbol data (stale data of the previous symbol must not consume the seed)', async () => {
    const dataA = sampleKlineData; // 5 根 → start 60
    const dataB = sampleKlineData.slice(0, 3); // 3 根 → start 33.33
    let resolveB!: (v: typeof dataB) => void;
    const getKline = vi
      .fn()
      .mockResolvedValueOnce(dataA)
      .mockImplementationOnce(() => new Promise<typeof dataB>((res) => (resolveB = res)));
    const provider: KLineDataProvider = { getKline };

    const { rerender } = render(
      <KLineChart
        symbol="AAA"
        visibleCount={2}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );
    await waitFor(() => expect(getKline).toHaveBeenCalledTimes(1));

    // 切换 symbol：切换瞬间旧数据仍在（清空发生在防抖后），
    // 播种必须等 BBB 自己的数据到达，并按 BBB 的长度计算
    rerender(
      <KLineChart
        symbol="BBB"
        visibleCount={2}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );
    await waitFor(() => expect(getKline).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveB(dataB);
    });

    await waitFor(() => {
      const zoomCalls = setOptionMock.mock.calls
        .map((c) => c[0] as { dataZoom?: Array<{ id?: string; start?: number }> })
        .filter((o) => Array.isArray(o?.dataZoom) && o.dataZoom.length > 0);
      const inside = zoomCalls[zoomCalls.length - 1]!.dataZoom!.find(
        (z) => z.id === 'kline-zoom-inside'
      );
      expect(inside?.start).toBeCloseTo(100 - (2 / 3) * 100, 5);
    });
  });

  it('neither mutates consumer echartsOption.dataZoom objects nor injects ranges into them', async () => {
    const userZoom: { type: 'slider'; yAxisIndex: number; start?: number; end?: number } = {
      type: 'slider',
      yAxisIndex: 0,
    };
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };

    render(
      <KLineChart
        symbol="user-zoom-case"
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
        echartsOption={{ dataZoom: [userZoom] }}
      />
    );

    await waitFor(() => {
      const zoomCalls = setOptionMock.mock.calls
        .map((c) => c[0] as { dataZoom?: Array<{ yAxisIndex?: number; start?: number }> })
        .filter((o) => Array.isArray(o?.dataZoom));
      const withUser = zoomCalls.find((o) => o.dataZoom!.some((z) => z.yAxisIndex === 0));
      expect(withUser).toBeTruthy();
      // 用户的额外 dataZoom 项不被强灌主图横轴范围
      const userItem = withUser!.dataZoom!.find((z) => z.yAxisIndex === 0)!;
      expect(userItem.start).toBeUndefined();
    });

    // 消费者传入的 props 对象本身绝不能被就地修改
    expect('start' in userZoom).toBe(false);
    expect('end' in userZoom).toBe(false);
  });

  it('hides zoom controls when showDataZoomSlider is false but keeps adjust buttons', async () => {
    const provider: KLineDataProvider = {
      getKline: vi.fn().mockResolvedValue(sampleKlineData),
    };

    render(
      <KLineChart
        symbol="nozoom-case"
        showDataZoomSlider={false}
        dataProvider={provider}
        requestOptions={{ debounceMs: 0 }}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '前复权' })).toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: '重置缩放' })).toBeNull();
    expect(screen.queryByRole('button', { name: '放大' })).toBeNull();
    expect(screen.queryByRole('button', { name: '撤销' })).toBeNull();
  });
});
