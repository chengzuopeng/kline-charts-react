import { buildTimelineOption } from './timelineBuilder';
import { lightTheme } from '@/types/theme';
import { sampleTimelineData } from '@/test/fixtures';

function seriesNames(option: ReturnType<typeof buildTimelineOption>): string[] {
  return ((option.series ?? []) as Array<{ name?: string }>).map((s) => s.name ?? '');
}

describe('buildTimelineOption', () => {
  it('draws the 昨收 line and colors by prevClose when provided', () => {
    const option = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      prevClose: 9.8,
    });
    expect(seriesNames(option)).toContain('昨收');
    // 末价 10.1 >= 昨收 9.8 → 上涨色
    const priceSeries = (option.series as Array<{ name?: string; lineStyle?: { color?: string } }>).find(
      (s) => s.name === '价格'
    );
    expect(priceSeries?.lineStyle?.color).toBe(lightTheme.upColor);
  });

  it('treats prevClose=0 as no baseline (no 昨收 line, neutral color, no division by zero)', () => {
    const option = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      prevClose: 0,
    });
    expect(seriesNames(option)).not.toContain('昨收');
    const priceSeries = (option.series as Array<{ name?: string; lineStyle?: { color?: string } }>).find(
      (s) => s.name === '价格'
    );
    expect(priceSeries?.lineStyle?.color).toBe(lightTheme.activeColor);
  });

  it('includes prevClose in the y-axis range so the 昨收 line survives gap opens', () => {
    // 跳空低开：全天价格 10~10.2，昨收 12 在价格区间之外
    const option = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      prevClose: 12,
    });
    const yAxis = (option.yAxis as Array<{ min?: number; max?: number }>)[0]!;
    expect(yAxis.max ?? 0).toBeGreaterThanOrEqual(12);
    expect(yAxis.min ?? Infinity).toBeLessThanOrEqual(10);
  });

  it('clamps grid heights to stay positive in tiny containers', () => {
    const option = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      prevClose: 9.8,
      containerHeight: 100,
    });
    const grids = option.grid as Array<{ height?: number }>;
    for (const grid of grids) {
      expect(grid.height ?? 0).toBeGreaterThan(0);
    }
  });

  it('omits dataZoom entirely when showDataZoom is false', () => {
    const withZoom = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      showDataZoom: true,
    });
    const withoutZoom = buildTimelineOption({
      data: sampleTimelineData,
      theme: lightTheme,
      showDataZoom: false,
    });
    expect((withZoom.dataZoom as unknown[]).length).toBe(2);
    expect((withoutZoom.dataZoom as unknown[]).length).toBe(0);
  });

  it('computes per-bar volume across day boundaries without negative bars', () => {
    // 跨日累计重置：次日累计量小于前日末累计量
    const data = [
      { time: '2024-01-04 14:59', price: 10, volume: 5000, amount: 50000, avgPrice: 10 },
      { time: '2024-01-05 09:30', price: 10.2, volume: 300, amount: 3060, avgPrice: 10.2 },
    ];
    const option = buildTimelineOption({ data, theme: lightTheme, prevClose: 10 });
    const volumeSeries = (option.series as Array<{ name?: string; data?: Array<{ value: number }> }>).find(
      (s) => s.name === '成交量'
    );
    const values = (volumeSeries?.data ?? []).map((d) => d.value);
    expect(values.every((v) => v >= 0)).toBe(true);
    expect(values[1]).toBe(300);
  });
});
