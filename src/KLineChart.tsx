import {
  useState,
  useEffect,
  useCallback,
  useImperativeHandle,
  forwardRef,
  useMemo,
  useRef,
} from 'react';
import type { EChartsOption } from 'echarts';
import type {
  KLineChartProps,
  KLineChartRef,
  PeriodType,
  IndicatorType,
  AdjustType,
  AutoRefreshOptions,
  VisibleRange,
} from '@/types';
import { getTheme } from '@/types/theme';
import { useKlineData, useEcharts, useZoomHistory } from '@/hooks';
import {
  buildOption,
  mergeOption,
  getDefaultPanes,
  DATA_ZOOM_INSIDE_ID,
  DATA_ZOOM_SLIDER_ID,
} from '@/utils/optionBuilder';
import { buildTimelineOption } from '@/utils/timelineBuilder';
import { useControllableValue } from '@/utils/controllable';
import { isMarketTradingTime } from '@/utils/marketSessions';
import { isTimelinePeriod } from '@/utils/period';
import { MAIN_INDICATOR_KEYS } from '@/utils/indicatorMeta';
import { Loading, PeriodSelector, IndicatorSelector, Toolbar, IndicatorDisplay, SubPaneTitle } from '@/components';
import styles from './KLineChart.module.css';

function isDataZoomEnabled(
  showDataZoomSlider: boolean | Partial<Record<PeriodType, boolean>>,
  period: PeriodType,
): boolean {
  if (typeof showDataZoomSlider === 'boolean') return showDataZoomSlider;
  return showDataZoomSlider[period] ?? true;
}

/**
 * K 线图表组件
 */
export const KLineChart = forwardRef<KLineChartRef, KLineChartProps>(function KLineChart(
  props,
  ref
) {
  const {
    symbol,
    market = 'A',
    period: controlledPeriod,
    defaultPeriod = 'daily',
    adjust: controlledAdjust,
    defaultAdjust = 'qfq',
    height = 500,
    width = '100%',
    theme = 'light',
    indicators: controlledIndicators,
    defaultIndicators = ['ma', 'volume', 'macd'],
    indicatorOptions,
    showToolbar = true,
    showPeriodSelector = true,
    showIndicatorSelector = true,
    showDataZoomSlider = true,
    maxSubPanes = 3,
    visibleCount = 60,
    onDataLoad,
    onPeriodChange,
    onAdjustChange,
    onIndicatorsChange,
    onVisibleRangeChange,
    onError,
    dataProvider,
    sdkOptions,
    requestOptions,
    autoRefresh,
    panes,
    echartsOption,
    echartsOptionMerge,
    className,
    style,
  } = props;

  // 内部状态
  const [period, setPeriod] = useControllableValue({
    value: controlledPeriod,
    defaultValue: defaultPeriod,
    onChange: onPeriodChange,
  });
  const [adjust, setAdjust] = useControllableValue({
    value: controlledAdjust,
    defaultValue: defaultAdjust,
    onChange: onAdjustChange,
  });
  const [indicators, setIndicators] = useControllableValue({
    value: controlledIndicators,
    defaultValue: defaultIndicators,
    onChange: onIndicatorsChange,
  });
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);

  // Refs
  const containerRef = useRef<HTMLDivElement>(null);
  const autoRefreshTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // 程序化 setOption 之后预期的 datazoom 回声（带武装时间戳：ECharts 未必回发事件，
  // 超时后失效，避免残留值误吞未来某次恰好同范围的真实用户缩放）
  const suppressedZoomRangeRef = useRef<(VisibleRange & { ts: number }) | null>(null);
  const hasReportedVisibleRangeRef = useRef(false);
  const previousVisibleRangeRef = useRef<VisibleRange | null>(null);

  // 主题配置
  const themeConfig = useMemo(() => getTheme(theme), [theme]);

  // 计算实际使用的面板配置
  const actualPanes = useMemo(
    () => panes ?? getDefaultPanes(indicators, { maxSubPanes }),
    [panes, indicators, maxSubPanes]
  );

  // 数据获取
  const { data, timelineData, prevClose, loading, loadingMore, error, hasMore, refresh, loadMore } = useKlineData({
    symbol,
    market,
    period,
    adjust,
    dataProvider,
    sdkOptions,
    requestOptions,
    indicatorOptions,
    indicators,
  });

  // ECharts 实例
  const { chartRef, setOption, getInstance, getDataURL, bindEvent } = useEcharts();

  // 缩放历史
  const { canUndo, canRedo, currentState, pushState, undo, redo, reset: resetZoom } = useZoomHistory();

  // 图表容器实际高度
  const [chartHeight, setChartHeight] = useState(500);
  
  // 监听图表容器高度变化
  useEffect(() => {
    const chartEl = chartRef.current;
    if (!chartEl) return;
    
    const updateHeight = () => {
      const h = chartEl.offsetHeight;
      if (h > 0) {
        setChartHeight(h);
      }
    };
    
    // 初始化
    updateHeight();
    
    // 监听 resize
    const observer = new ResizeObserver(updateHeight);
    observer.observe(chartEl);
    
    return () => observer.disconnect();
  }, [chartRef]);
  

  // 解析自动刷新配置
  const autoRefreshConfig = useMemo((): AutoRefreshOptions | null => {
    if (!autoRefresh) return null;
    if (autoRefresh === true) {
      return { intervalMs: 5000, onlyTradingTime: true };
    }
    return autoRefresh;
  }, [autoRefresh]);

  // 自动刷新逻辑
  useEffect(() => {
    // 清除之前的定时器
    if (autoRefreshTimerRef.current) {
      clearInterval(autoRefreshTimerRef.current);
      autoRefreshTimerRef.current = null;
    }

    // 只在分时周期启用自动刷新
    if (!autoRefreshConfig || !isTimelinePeriod(period)) return;

    const { intervalMs = 5000, onlyTradingTime = true } = autoRefreshConfig;

    autoRefreshTimerRef.current = setInterval(() => {
      if (onlyTradingTime && !isMarketTradingTime(market)) return;
      refresh();
    }, intervalMs);

    return () => {
      if (autoRefreshTimerRef.current) {
        clearInterval(autoRefreshTimerRef.current);
      }
    };
  }, [autoRefreshConfig, market, period, refresh]);

  // 监听 hover 事件获取数据索引
  useEffect(() => {
    const unbind = bindEvent('mousemove', (params: unknown) => {
      const p = params as { dataIndex?: number } | undefined;
      if (p?.dataIndex !== undefined) {
        setHoverIndex(p.dataIndex);
      }
    });
    
    const unbindLeave = bindEvent('mouseout', () => {
      setHoverIndex(null);
    });

    return () => {
      unbind();
      unbindLeave();
    };
  }, [bindEvent]);

  // dataZoom 事件统一处理：缩放历史 + loadMore 触发 + actualZoomRef 同步
  const loadMoreRef = useRef(loadMore);
  const hasMoreRef = useRef(hasMore);
  const loadingMoreRef = useRef(loadingMore);
  const prevDataLenRef = useRef(0);
  const prevFirstDateRef = useRef('');
  // 播种控制：key 变化即置 pending，直到该 key 的真实数据到达才播种。
  // （比对比 prevKey 更稳：中间切到一个加载失败的 key 不会把播种状态卡在旧 key 上）
  const lastZoomKeyRef = useRef('');
  const pendingSeedRef = useRef(true);
  const growthKeyRef = useRef('');
  const actualZoomRef = useRef({ start: 0, end: 100 });

  // 当前周期是否启用缩放（dataZoom 组件是否存在）
  const zoomEnabled = isDataZoomEnabled(showDataZoomSlider, period);

  const calcInitialStart = useCallback((total: number) => {
    return total > 0 ? Math.max(0, 100 - (visibleCount / total) * 100) : 0;
  }, [visibleCount]);

  const getCurrentVisibleRange = useCallback((): VisibleRange => {
    const option = getInstance()?.getOption();
    const zoomOptions = option?.dataZoom as Array<{ id?: string; start?: number; end?: number }> | undefined;
    const currentZoom =
      zoomOptions?.find((item) => item.id === DATA_ZOOM_INSIDE_ID) ??
      zoomOptions?.find((item) => item.id === DATA_ZOOM_SLIDER_ID) ??
      zoomOptions?.[0];

    return {
      start: Number(currentZoom?.start ?? actualZoomRef.current.start),
      end: Number(currentZoom?.end ?? actualZoomRef.current.end),
    };
  }, [getInstance]);

  // 用 effect 同步最新值到 ref（render 期直接写 ref 会触发 react-hooks/refs 报错）
  useEffect(() => {
    loadMoreRef.current = loadMore;
    hasMoreRef.current = hasMore;
    loadingMoreRef.current = loadingMore;
  }, [loadMore, hasMore, loadingMore]);

  useEffect(() => {
    const unbind = bindEvent('datazoom', (params: unknown) => {
      // 优先从事件参数取范围（避免 getOption() 深拷贝整个 option 的开销），
      // 参数缺失时才回退读取实例
      const p = params as { start?: number; end?: number; batch?: { start?: number; end?: number; dataZoomId?: string }[] };
      const batch = p?.batch ?? [];
      const insideBatch = batch.find((b) => b?.dataZoomId === DATA_ZOOM_INSIDE_ID);
      const eventStart = p?.start ?? insideBatch?.start ?? batch[0]?.start;
      const eventEnd = p?.end ?? insideBatch?.end ?? batch[0]?.end;
      const range: VisibleRange =
        eventStart !== undefined && eventEnd !== undefined
          ? { start: eventStart, end: eventEnd }
          : getCurrentVisibleRange();

      // 程序化 setOption 触发的回声事件：跳过入栈（武装 200ms 内有效）
      const suppressedRange = suppressedZoomRangeRef.current;
      if (
        suppressedRange &&
        Date.now() - suppressedRange.ts < 200 &&
        Math.abs(suppressedRange.start - range.start) < 0.01 &&
        Math.abs(suppressedRange.end - range.end) < 0.01
      ) {
        suppressedZoomRangeRef.current = null;
        actualZoomRef.current = range;
        return;
      }

      suppressedZoomRangeRef.current = null;
      actualZoomRef.current = range;
      pushState(range);

      // 滚到最左侧 → 触发加载更多历史
      if (range.start <= 1 && hasMoreRef.current && !loadingMoreRef.current
          && !isTimelinePeriod(period)) {
        loadMoreRef.current();
      }
    });
    return unbind;
  }, [bindEvent, getCurrentVisibleRange, pushState, period]);

  // 数据从左侧增长（loadMore 追加历史）时，调整 dataZoom 保持可视区域不变
  const firstDate = data[0]?.date ?? '';
  useEffect(() => {
    if (isTimelinePeriod(period)) return;
    const growthKey = `${symbol}_${market}_${period}_${adjust}`;
    if (growthKeyRef.current !== growthKey) {
      // 切换股票/周期/复权：只记录基线、不做补偿。
      // data 已由 hook 按当前 key 过滤：未加载时为 []（基线 0），
      // 防抖内往返（A→B→A）时立即就是本 key 的真实数据（基线 N）——
      // 两种情况下记录的都是可信基线，后续 loadMore 补偿不会漏拍或误拍
      growthKeyRef.current = growthKey;
      prevDataLenRef.current = data.length;
      prevFirstDateRef.current = firstDate;
      return;
    }
    const prevLen = prevDataLenRef.current;
    const curLen = data.length;
    const prevFirstDate = prevFirstDateRef.current;
    prevDataLenRef.current = curLen;
    prevFirstDateRef.current = firstDate;
    // 仅当「首根日期变早」才是左侧补历史；同 key 刷新在右侧追加新 K 线
    // （首根不变、长度变大）不应做 +added 的左移补偿
    const prepended = prevLen > 0 && curLen > prevLen && firstDate !== '' && firstDate < prevFirstDate;
    if (prepended && zoomEnabled) {
      const added = curLen - prevLen;
      const { start, end } = actualZoomRef.current;
      const newStart = ((start / 100) * prevLen + added) / curLen * 100;
      const newEnd = ((end / 100) * prevLen + added) / curLen * 100;
      const safeStart = Math.max(0, Math.min(100, newStart));
      const safeEnd = Math.max(safeStart, Math.min(100, newEnd));
      suppressedZoomRangeRef.current = { start: safeStart, end: safeEnd, ts: Date.now() };
      setOption({
        dataZoom: [
          { id: DATA_ZOOM_INSIDE_ID, start: safeStart, end: safeEnd },
          { id: DATA_ZOOM_SLIDER_ID, start: safeStart, end: safeEnd },
        ],
      });
      actualZoomRef.current = { start: safeStart, end: safeEnd };
      // 历史栈里的百分比基于旧的数据长度，重索引后已失去意义：
      // 以补偿后的真实窗口重置历史，保证 getVisibleRange / onVisibleRangeChange /
      // 撤销基准与图表一致（否则 undo 会把过期百分比套到新数据上乱跳）
      resetZoom({ start: safeStart, end: safeEnd });
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.length, firstDate, symbol, market, period, adjust]);

  useEffect(() => {
    if (!onVisibleRangeChange) {
      return;
    }

    if (!hasReportedVisibleRangeRef.current) {
      hasReportedVisibleRangeRef.current = true;
      previousVisibleRangeRef.current = currentState;
      return;
    }

    if (
      previousVisibleRangeRef.current?.start === currentState.start &&
      previousVisibleRangeRef.current?.end === currentState.end
    ) {
      return;
    }

    previousVisibleRangeRef.current = currentState;
    onVisibleRangeChange(currentState);
  }, [currentState, onVisibleRangeChange]);

  // 构建并设置图表配置
  useEffect(() => {
    const isTimeline = isTimelinePeriod(period);

    // key 侦测必须先于任何 early-return：切到一个加载失败/无数据的 key
    // 也要把播种标记置起，回切时才能正确重播初始缩放
    const zoomKey = `${symbol}_${market}_${period}_${adjust}`;
    if (lastZoomKeyRef.current !== zoomKey) {
      lastZoomKeyRef.current = zoomKey;
      pendingSeedRef.current = true;
    }

    // 分时周期：等 timelineData 就绪再渲染，避免先闪蜡烛图
    if (isTimeline) {
      if (timelineData.length === 0) return;
    } else if (data.length === 0 && !loading) {
      return;
    }

    const hasRealData = isTimeline ? timelineData.length > 0 : data.length > 0;

    // 仅在「本次将渲染真实数据」时播种初始缩放：
    // 冷加载的 loading 空渲染不播种，避免 visibleCount 初始窗口被 {0,100} 顶掉；
    // 陈旧数据（hook 已按 key 过滤为空）同样不会误触发播种
    if (pendingSeedRef.current && hasRealData) {
      pendingSeedRef.current = false;
      const initial =
        !isTimeline && zoomEnabled
          ? { start: calcInitialStart(data.length), end: 100 }
          : { start: 0, end: 100 }; // 分时 / 关闭缩放：显示全部
      actualZoomRef.current = initial;
      // 让缩放历史与真实初始窗口对齐（getVisibleRange / 撤销基准正确，且不跨股票残留）
      resetZoom(initial);
    }

    let chartOption: EChartsOption;

    // 分时图使用专门的构建器
    if (isTimeline) {
      chartOption = buildTimelineOption({
        data: timelineData,
        theme: themeConfig,
        prevClose: prevClose ?? undefined,
        containerHeight: chartHeight,
        showDataZoom: zoomEnabled,
      }) as EChartsOption;
    } else {
      // K 线图
      chartOption = buildOption({
        data,
        theme: themeConfig,
        indicators,
        panes: actualPanes,
        containerHeight: chartHeight,
        indicatorOptions,
        showDataZoomSlider: zoomEnabled,
      });
    }

    const mergedOption = mergeOption(
      chartOption,
      echartsOption,
      echartsOptionMerge?.mode
    );

    // 将缩放状态注入内部 dataZoom（replaceMerge 重建后 slider 才不会回到满格）。
    // 只填充内部两个 id 且以「拷贝」方式写入：
    // - 不触碰消费者通过 echartsOption.dataZoom 传入的额外项（避免把主图横轴
    //   百分比强灌给用户的 yAxis zoom 等）
    // - 不就地修改任何对象（mergeDataZoom 会按引用透传用户的 props 对象）
    const zoomState = actualZoomRef.current;
    const mergedDataZoom = (mergedOption as EChartsOption).dataZoom;
    if (Array.isArray(mergedDataZoom) && mergedDataZoom.length > 0) {
      (mergedOption as EChartsOption).dataZoom = mergedDataZoom.map((dz) => {
        const z = dz as { id?: string; start?: number; end?: number };
        const isInternal = z?.id === DATA_ZOOM_INSIDE_ID || z?.id === DATA_ZOOM_SLIDER_ID;
        if (!isInternal || (z.start !== undefined && z.end !== undefined)) return dz;
        return { ...z, start: z.start ?? zoomState.start, end: z.end ?? zoomState.end };
      }) as EChartsOption['dataZoom'];
    }

    // 始终 replaceMerge dataZoom，确保 showDataZoomSlider 变化时能正确增删
    const replaceMerge = Array.from(
      new Set([
        'series',
        'xAxis',
        'yAxis',
        'grid',
        'title',
        'dataZoom',
        ...(echartsOptionMerge?.replaceMerge ?? []),
      ])
    );

    // 使用 replaceMerge 来保留 dataZoom 的状态（用户的缩放操作）
    // 同时包含 title 以确保 "暂无数据" 提示能被正确清除
    setOption(mergedOption as EChartsOption, {
      replaceMerge,
    });
  }, [
    data,
    timelineData,
    prevClose,
    themeConfig,
    indicators,
    actualPanes,
    chartHeight,
    echartsOption,
    echartsOptionMerge,
    indicatorOptions,
    setOption,
    loading,
    period,
    zoomEnabled,
    symbol,
    market,
    adjust,
    calcInitialStart,
    resetZoom,
  ]);

  // 数据加载回调
  useEffect(() => {
    if (data.length > 0 && onDataLoad) {
      onDataLoad(data);
    }
  }, [data, onDataLoad]);

  // 错误回调
  useEffect(() => {
    if (error && onError) {
      onError(error);
    }
  }, [error, onError]);

  // 周期切换
  const handlePeriodChange = useCallback(
    (newPeriod: PeriodType) => {
      if (newPeriod === period) return;
      setPeriod(newPeriod);
    },
    [period, setPeriod]
  );

  // 复权切换
  const handleAdjustChange = useCallback((newAdjust: AdjustType) => {
    if (newAdjust === adjust) return;
    setAdjust(newAdjust);
  }, [adjust, setAdjust]);

  // 指标切换
  const handleIndicatorsChange = useCallback((newIndicators: IndicatorType[]) => {
    setIndicators(newIndicators);
  }, [setIndicators]);

  const applyZoom = useCallback(
    (start: number, end: number, commit = true) => {
      // 当前周期未启用缩放时没有 dataZoom 组件可写，直接忽略
      if (!zoomEnabled) return;

      const safeStart = Math.max(0, Math.min(100, start));
      const safeEnd = Math.max(safeStart, Math.min(100, end));

      // 无论是否入栈，都抑制本次 setOption 触发的 datazoom 回声，
      // 避免程序化缩放被读回后重复 pushState（撤销需要按两次）
      suppressedZoomRangeRef.current = { start: safeStart, end: safeEnd, ts: Date.now() };
      actualZoomRef.current = { start: safeStart, end: safeEnd };

      setOption({
        dataZoom: [
          { id: DATA_ZOOM_INSIDE_ID, start: safeStart, end: safeEnd },
          { id: DATA_ZOOM_SLIDER_ID, start: safeStart, end: safeEnd },
        ],
      });

      if (commit) {
        pushState({ start: safeStart, end: safeEnd });
      }
    },
    [setOption, pushState, zoomEnabled]
  );

  // 缩放操作 - 基于当前状态进行相对调整
  const handleZoomIn = useCallback(() => {
    const { start, end } = currentState;
    const range = end - start;
    const newRange = Math.max(range * 0.6, 5); // 缩小到 60%，最小 5%
    const center = (start + end) / 2;
    const newStart = Math.max(0, center - newRange / 2);
    const newEnd = Math.min(100, center + newRange / 2);

    applyZoom(newStart, newEnd);
  }, [applyZoom, currentState]);

  const handleZoomOut = useCallback(() => {
    const { start, end } = currentState;
    const range = end - start;
    const newRange = Math.min(range * 1.5, 100); // 放大到 150%，最大 100%
    const center = (start + end) / 2;
    const newStart = Math.max(0, center - newRange / 2);
    const newEnd = Math.min(100, center + newRange / 2);

    applyZoom(newStart, newEnd);
  }, [applyZoom, currentState]);

  // 平移操作 - 基于当前状态进行相对调整
  const handlePanLeft = useCallback(() => {
    const { start, end } = currentState;
    const range = end - start;
    const step = range * 0.2; // 平移 20% 范围
    const newStart = Math.max(0, start - step);
    const newEnd = newStart + range;

    applyZoom(newStart, newEnd);
  }, [applyZoom, currentState]);

  const handlePanRight = useCallback(() => {
    const { start, end } = currentState;
    const range = end - start;
    const step = range * 0.2; // 平移 20% 范围
    const newEnd = Math.min(100, end + step);
    const newStart = newEnd - range;

    applyZoom(newStart, newEnd);
  }, [applyZoom, currentState]);

  // 撤销/重做
  const handleUndo = useCallback(() => {
    const state = undo();
    if (state) {
      applyZoom(state.start, state.end, false);
    }
  }, [undo, applyZoom]);

  const handleRedo = useCallback(() => {
    const state = redo();
    if (state) {
      applyZoom(state.start, state.end, false);
    }
  }, [redo, applyZoom]);

  // 重置
  const handleReset = useCallback(() => {
    // 当前周期未启用缩放时整体 no-op（与 applyZoom 一致）：
    // 否则历史栈被重置成 visibleCount 窗口，而图表实际渲染的是全量视图，
    // getVisibleRange / onVisibleRangeChange 会与真实视图脱节
    if (!zoomEnabled) return;
    const start = calcInitialStart(data.length);
    applyZoom(start, 100, false);
    resetZoom({ start, end: 100 });
  }, [applyZoom, resetZoom, calcInitialStart, data.length, zoomEnabled]);

  // 全屏切换
  const handleFullscreen = useCallback(() => {
    if (!containerRef.current) return;

    if (!document.fullscreenElement) {
      containerRef.current.requestFullscreen().then(() => {
        setIsFullscreen(true);
      }).catch(() => {
        // 全屏失败，忽略
      });
    } else {
      document.exitFullscreen().then(() => {
        setIsFullscreen(false);
      }).catch(() => {
        // 退出全屏失败，忽略
      });
    }
  }, []);

  // 监听全屏变化
  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(!!document.fullscreenElement);
    };

    document.addEventListener('fullscreenchange', handleFullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, []);

  // 暴露 ref 方法
  useImperativeHandle(
    ref,
    () => ({
      refresh,
      setPeriod: handlePeriodChange,
      setAdjust: handleAdjustChange,
      setIndicators: handleIndicatorsChange,
      zoomTo: (start: number, end: number) => {
        applyZoom(start, end);
      },
      resetZoom: handleReset,
      getVisibleRange: () => currentState,
      getEchartsInstance: () => getInstance(),
      exportImage: (type?: 'png' | 'jpeg') =>
        getDataURL({ type, backgroundColor: themeConfig.backgroundColor }),
      getData: () => data,
    }),
    [
      refresh,
      handlePeriodChange,
      handleAdjustChange,
      handleIndicatorsChange,
      handleReset,
      applyZoom,
      currentState,
      getInstance,
      getDataURL,
      data,
      themeConfig.backgroundColor,
    ]
  );

  // CSS 变量
  const cssVars = useMemo(
    () =>
      ({
        '--kline-bg-color': themeConfig.backgroundColor,
        '--kline-text-color': themeConfig.textColor,
        '--kline-text-secondary': themeConfig.textColorSecondary,
        '--kline-border-color': themeConfig.gridLineColor,
        '--kline-active-color': themeConfig.activeColor,
        '--kline-hover-bg': theme === 'dark' ? '#2a2a2a' : '#f5f5f5',
        '--kline-tag-bg': theme === 'dark' ? '#2a2a2a' : '#f0f0f0',
        '--kline-text-disabled': theme === 'dark' ? '#444' : '#ccc',
      }) as React.CSSProperties,
    [themeConfig, theme]
  );

  // 判断是否显示主图指标数值（MA/BOLL/SAR/KC）
  const showIndicatorDisplay =
    indicators.some((indicator) => MAIN_INDICATOR_KEYS.includes(indicator)) &&
    !isTimelinePeriod(period) &&
    data.length > 0;

  return (
    <div
      ref={containerRef}
      className={`${styles.container} ${isFullscreen ? styles.fullscreen : ''} ${className ?? ''}`}
      style={{ ...cssVars, width, height: isFullscreen ? '100vh' : height, ...style }}
    >
      {/* 周期选择器 */}
      {showPeriodSelector && (
        <PeriodSelector value={period} onChange={handlePeriodChange} />
      )}

      {/* 工具栏 */}
      {showToolbar && !isTimelinePeriod(period) && (
        <Toolbar
          adjust={adjust}
          onAdjustChange={handleAdjustChange}
          canUndo={canUndo}
          canRedo={canRedo}
          onUndo={handleUndo}
          onRedo={handleRedo}
          onZoomIn={handleZoomIn}
          onZoomOut={handleZoomOut}
          onPanLeft={handlePanLeft}
          onPanRight={handlePanRight}
          onReset={handleReset}
          onFullscreen={handleFullscreen}
          showZoomControls={zoomEnabled}
        />
      )}

      {/* 分时模式工具栏（简化版） */}
      {showToolbar && isTimelinePeriod(period) && (
        <div className={styles.timelineToolbar}>
          <span className={styles.timelineLabel}>分时走势</span>
          <button
            type="button"
            className={styles.refreshButton}
            onClick={refresh}
            disabled={loading}
          >
            刷新
          </button>
          <button
            type="button"
            className={styles.fullscreenButton}
            onClick={handleFullscreen}
          >
            {isFullscreen ? '退出全屏' : '全屏'}
          </button>
        </div>
      )}

      {/* 主图指标数值显示（MA/BOLL/SAR/KC） */}
      {showIndicatorDisplay && (
        <IndicatorDisplay data={data} indicators={indicators} hoverIndex={hoverIndex} theme={themeConfig} />
      )}

      {/* 图表区域 */}
      <div className={styles.chartWrapper}>
        {/* 分时周期 data 恒为空，覆盖层按各自的数据通道判断，
            避免自动刷新（保留旧图等待新数据）期间 spinner/错误层反复闪烁遮挡 */}
        {loading &&
          (isTimelinePeriod(period) ? timelineData.length === 0 : data.length === 0) && <Loading />}
        {error &&
          (isTimelinePeriod(period) ? timelineData.length === 0 : data.length === 0) && (
          <div className={styles.error}>
            <span>加载失败：{error.message}</span>
            <button type="button" onClick={refresh}>
              重试
            </button>
          </div>
        )}
        <div
          ref={chartRef as React.RefObject<HTMLDivElement>}
          className={styles.chart}
          style={{ visibility: data.length > 0 || timelineData.length > 0 ? 'visible' : 'hidden' }}
        />
        {/* 副图标题 */}
        {!isTimelinePeriod(period) && data.length > 0 && (
          <SubPaneTitle
            panes={actualPanes}
            data={data}
            hoverIndex={hoverIndex}
            containerHeight={chartHeight}
          />
        )}
      </div>

      {/* 指标选择器（分时模式不显示） */}
      {showIndicatorSelector && !isTimelinePeriod(period) && (
        <IndicatorSelector value={indicators} onChange={handleIndicatorsChange} maxSubPanes={maxSubPanes} />
      )}
    </div>
  );
});
