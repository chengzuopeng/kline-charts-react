import type { PeriodType } from '@/types';

/** 分时类周期（单日分时 / 五日分时） */
export type TimelinePeriod = 'timeline' | 'timeline5';

/**
 * 判断是否为分时周期
 */
export function isTimelinePeriod(period: PeriodType): period is TimelinePeriod {
  return period === 'timeline' || period === 'timeline5';
}
