import { useId } from 'react';
import { formatPrice } from '../lib/tokens';

function scalePoints(points: number[], width: number, height: number, padX: number, padY: number) {
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min;
  const coords = points.map((value, index) => {
    const x =
      points.length === 1 ? width / 2 : padX + (index / (points.length - 1)) * (width - padX * 2);
    const y = span === 0 ? height / 2 : padY + (1 - (value - min) / span) * (height - padY * 2);
    return { x, y };
  });
  return { coords, min, max };
}

function linePath(coords: Array<{ x: number; y: number }>): string {
  return coords
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${point.x.toFixed(2)} ${point.y.toFixed(2)}`)
    .join(' ');
}

interface ChartProps {
  points: number[];
  positive?: boolean | null;
}

/** Small trend line for market cards. */
export function Sparkline({ points, positive }: ChartProps) {
  if (points.length < 2) {
    return <span className="sparkline sparkline-empty" aria-hidden="true" />;
  }
  const up = positive ?? points[points.length - 1] >= points[0];
  const { coords } = scalePoints(points, 96, 34, 2, 3);
  return (
    <svg
      className={`sparkline ${up ? 'spark-up' : 'spark-down'}`}
      viewBox="0 0 96 34"
      preserveAspectRatio="none"
      role="img"
      aria-label={`Price trend over 24 hours, ${up ? 'up' : 'down'}`}
    >
      <path
        d={linePath(coords)}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** Large price chart for the token page. */
export function PriceChart({ points, positive }: ChartProps) {
  const gradientId = `chart-fill-${useId().replace(/:/g, '')}`;
  const width = 560;
  const height = 200;

  if (points.length < 2) {
    return (
      <div className="price-chart price-chart-empty" role="img" aria-label="No price history yet">
        <span>No price history yet. The chart starts when the pool is read.</span>
      </div>
    );
  }

  const up = positive ?? points[points.length - 1] >= points[0];
  const { coords, min, max } = scalePoints(points, width, height, 6, 14);
  const line = linePath(coords);
  const first = coords[0];
  const last = coords[coords.length - 1];
  const area = `${line} L ${last.x.toFixed(2)} ${height} L ${first.x.toFixed(2)} ${height} Z`;

  return (
    <div className={`price-chart ${up ? 'chart-up' : 'chart-down'}`}>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" role="img" aria-label="Price history in XRP">
        <defs>
          <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="currentColor" stopOpacity="0.3" />
            <stop offset="100%" stopColor="currentColor" stopOpacity="0" />
          </linearGradient>
        </defs>
        <path d={area} fill={`url(#${gradientId})`} />
        <path
          className="price-chart-line"
          d={line}
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          vectorEffect="non-scaling-stroke"
          pathLength={1}
        />
        <circle className="price-chart-dot" cx={last.x} cy={last.y} r="4.5" fill="currentColor" />
      </svg>
      <div className="price-chart-axis">
        <span>High {formatPrice(max)} XRP</span>
        <span>Low {formatPrice(min)} XRP</span>
      </div>
    </div>
  );
}
