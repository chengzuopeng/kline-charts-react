import { useEffect, useRef, useState } from 'react';
import { KLineChart, type KLineChartRef, type MarketType, type PeriodType } from 'kline-charts-react';

const DEMO_STOCKS = [
  { symbol: 'sh600519', name: '贵州茅台', market: 'A' as MarketType },
  { symbol: 'sh601318', name: '中国平安', market: 'A' as MarketType },
  { symbol: 'sz000001', name: '平安银行', market: 'A' as MarketType },
  { symbol: 'sh000001', name: '上证指数', market: 'A' as MarketType },
  { symbol: '00700', name: '腾讯控股', market: 'HK' as MarketType },
  // 美股代码需带交易所前缀（105=纳斯达克 / 106=NYSE / 107=AMEX）
  { symbol: '105.AAPL', name: '苹果', market: 'US' as MarketType },
];

const PERIODS: Record<PeriodType, { cn: string; tag: string }> = {
  timeline: { cn: '分时', tag: 'RT' },
  timeline5: { cn: '五日', tag: '5D' },
  '1': { cn: '1分', tag: '1m' },
  '5': { cn: '5分', tag: '5m' },
  '15': { cn: '15分', tag: '15m' },
  '30': { cn: '30分', tag: '30m' },
  '60': { cn: '60分', tag: '60m' },
  daily: { cn: '日K', tag: '1D' },
  weekly: { cn: '周K', tag: '1W' },
  monthly: { cn: '月K', tag: '1M' },
};

const SPECS = [
  { en: 'Markets', cn: '多市场', desc: 'A 股 · 港股 · 美股，全部周期可用，上方切换 00700 / 105.AAPL 体验' },
  { en: 'Periods', cn: '全周期', desc: '分时 · 五日 · 分钟线 · 日K · 周K · 月K，图内顶部切换；五日均价按交易日重置、日期分隔' },
  {
    en: 'Indicators',
    cn: '技术指标',
    desc: 'MA / MACD / BOLL / KDJ / RSI / WR / BIAS / CCI / ATR / OBV / ROC / DMI / SAR / KC，图内下方指标栏切换',
  },
  { en: 'Adjust', cn: '复权', desc: '不复权 · 前复权 · 后复权' },
  { en: 'Interaction', cn: '交互', desc: '缩放 · 平移 · 十字准线 · 撤销 / 重做 · 全屏（工具栏右侧）' },
  { en: 'Auto Refresh', cn: '自动刷新', desc: '分时模式 5 秒轮询，等待期间保留旧图原地更新；右上角勾选开启' },
  { en: 'Theme', cn: '主题', desc: '深浅色一键切换，图表与页面联动（右上角）' },
  { en: 'Export', cn: '导出', desc: '一键导出当前图表 PNG（右上角按钮）' },
];

function BrandMark() {
  return (
    <svg className="brand-mark" width="22" height="22" viewBox="0 0 32 32" aria-hidden="true">
      <rect x="8" y="3" width="2" height="26" fill="var(--up)" />
      <rect x="4" y="8" width="10" height="12" fill="var(--up)" />
      <rect x="23" y="6" width="2" height="22" fill="var(--down)" />
      <rect x="19" y="13" width="10" height="9" fill="var(--down)" />
    </svg>
  );
}

function App() {
  const chartRef = useRef<KLineChartRef>(null);
  const [selectedStock, setSelectedStock] = useState(DEMO_STOCKS[0]!);
  const [theme, setTheme] = useState<'light' | 'dark'>('dark');
  const [inputSymbol, setInputSymbol] = useState('');
  const [period, setPeriod] = useState<PeriodType>('daily');
  const [autoRefresh, setAutoRefresh] = useState(false);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  const handleExport = () => {
    const dataUrl = chartRef.current?.exportImage('png');
    if (dataUrl) {
      const link = document.createElement('a');
      link.download = `${selectedStock.symbol}_kline.png`;
      link.href = dataUrl;
      link.click();
    }
  };

  const handleCustomSymbol = () => {
    if (inputSymbol.trim()) {
      setSelectedStock({
        symbol: inputSymbol.trim(),
        name: inputSymbol.trim(),
        market: 'A',
      });
    }
  };

  const refreshLive = autoRefresh && (period === 'timeline' || period === 'timeline5');

  return (
    <div className="page">
      <header className="masthead rise">
        <div className="brand">
          <BrandMark />
          <div>
            <h1 className="brand-name">KLine Charts</h1>
            <p className="brand-sub">
              专业级股票 K 线 React 组件
              <span className="brand-tag">PLAYGROUND</span>
            </p>
          </div>
        </div>
        <div className="controls">
          <label className="check">
            <input
              type="checkbox"
              checked={autoRefresh}
              onChange={(e) => setAutoRefresh(e.target.checked)}
            />
            自动刷新
            <span className="check-hint">分时生效</span>
          </label>
          <button className="btn btn-accent" onClick={handleExport}>
            导出 PNG
          </button>
          <div className="seg" role="group" aria-label="主题切换">
            <button
              className={theme === 'light' ? 'seg-on' : ''}
              aria-pressed={theme === 'light'}
              onClick={() => setTheme('light')}
            >
              LIGHT
            </button>
            <button
              className={theme === 'dark' ? 'seg-on' : ''}
              aria-pressed={theme === 'dark'}
              onClick={() => setTheme('dark')}
            >
              DARK
            </button>
          </div>
          <a
            className="ext"
            href="https://github.com/chengzuopeng/kline-charts-react"
            target="_blank"
            rel="noreferrer"
          >
            GitHub<span className="ext-arrow">↗</span>
          </a>
        </div>
      </header>

      <section className="deck rise r1" aria-label="股票列表">
        <span className="deck-label">Watchlist</span>
        <div className="chips">
          {DEMO_STOCKS.map((stock) => {
            const active = selectedStock.symbol === stock.symbol;
            return (
              <button
                key={stock.symbol}
                className={active ? 'chip chip-on' : 'chip'}
                aria-pressed={active}
                onClick={() => setSelectedStock(stock)}
              >
                <span className="chip-name">{stock.name}</span>
                <span className="chip-code">{stock.symbol.toUpperCase()}</span>
                <span className="chip-mkt">{stock.market}</span>
              </button>
            );
          })}
        </div>
        <div className="lookup">
          <input
            className="lookup-input"
            type="text"
            placeholder="sh600000"
            aria-label="A 股代码"
            value={inputSymbol}
            onChange={(e) => setInputSymbol(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && handleCustomSymbol()}
          />
          <button className="btn" onClick={handleCustomSymbol}>
            加载
          </button>
        </div>
      </section>

      <div className="status rise r2">
        <span className="status-sym">{selectedStock.symbol.toUpperCase()}</span>
        <span className="status-name">{selectedStock.name}</span>
        <i className="status-div" />
        <span className="stat">
          <span className="stat-k">市场</span>
          <span className="stat-v">{selectedStock.market}</span>
        </span>
        <i className="status-div" />
        <span className="stat">
          <span className="stat-k">周期</span>
          <span className="stat-v">{PERIODS[period].cn}</span>
          <span className="stat-t">{PERIODS[period].tag}</span>
        </span>
        {refreshLive && (
          <>
            <i className="status-div" />
            <span className="live">
              <i className="live-dot" />
              AUTO 5S
            </span>
          </>
        )}
      </div>

      <section className="chart-panel rise r3">
        <KLineChart
          ref={chartRef}
          symbol={selectedStock.symbol}
          market={selectedStock.market}
          height={750}
          theme={theme}
          defaultIndicators={['ma', 'volume', 'macd']}
          autoRefresh={autoRefresh ? { intervalMs: 5000, onlyTradingTime: false } : false}
          onDataLoad={(data) => {
            console.log('数据加载完成:', data.length, '条');
          }}
          onPeriodChange={(p: PeriodType) => {
            console.log('周期切换:', p);
            setPeriod(p);
          }}
          onError={(error: Error) => {
            console.error('加载失败:', error);
          }}
        />
      </section>

      <section className="specs rise r4">
        <h2 className="specs-label">
          Capabilities<span>功能特性</span>
        </h2>
        <dl className="specs-grid">
          {SPECS.map((item) => (
            <div className="spec" key={item.en}>
              <dt>
                <div className="spec-cn">{item.cn}</div>
                <div className="spec-en">{item.en}</div>
              </dt>
              <dd>{item.desc}</dd>
            </div>
          ))}
        </dl>
      </section>

      <footer className="foot">
        <span>KLine Charts v0.1.0</span>
        <span>ECharts × stock-sdk</span>
        <a href="https://github.com/chengzuopeng/kline-charts-react" target="_blank" rel="noreferrer">
          GitHub
        </a>
        <a href="https://www.npmjs.com/package/kline-charts-react" target="_blank" rel="noreferrer">
          npm
        </a>
      </footer>
    </div>
  );
}

export default App;
