import { memo, useEffect, useRef } from 'react';
import { BarController, BarElement, CategoryScale, Chart, LinearScale, Tooltip } from 'chart.js';
import { useApp } from '../../context/AppContext';
import { num } from './FuelParts';

Chart.register(BarController, BarElement, CategoryScale, LinearScale, Tooltip);

type Point = { label: string; date: string; litres: number; fills: number };

function FuelBars({ points }: { points: Point[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { isDark, t } = useApp();
  const { liters, fillsUnit } = t.fuel.summary;

  useEffect(() => {
    const element = canvas.current;
    if (!element || typeof CanvasRenderingContext2D === 'undefined') return;
    const ink = isDark ? '#cbd5e1' : '#334155';
    const muted = isDark ? '#94a3b8' : '#64748b';
    const accent = isDark ? '#38bdf8' : '#0284c7';
    const font = getComputedStyle(element).fontFamily;
    let gradient: CanvasGradient | undefined;
    let bounds = '';
    const chart = new Chart(element, {
      type: 'bar',
      data: {
        labels: points.map(p => p.label),
        datasets: [{
          data: points.map(p => p.litres),
          maxBarThickness: 52, barPercentage: 0.82, categoryPercentage: 0.85,
          borderRadius: 6, hoverBackgroundColor: isDark ? '#67e8f9' : '#0369a1',
          backgroundColor: ({ chart }) => {
            const area = chart.chartArea;
            if (!area) return accent;
            const key = `${area.top}:${area.bottom}`;
            if (!gradient || bounds !== key) {
              bounds = key;
              gradient = chart.ctx.createLinearGradient(0, area.top, 0, area.bottom);
              gradient.addColorStop(0, isDark ? '#67e8f9' : '#0ea5e9');
              gradient.addColorStop(1, isDark ? '#0284c7' : '#2563eb');
            }
            return gradient;
          },
        }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        animation: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? false : { duration: 350 },
        layout: { padding: { top: 20 } },
        interaction: { mode: 'index', intersect: false, axis: 'x' },
        plugins: {
          tooltip: {
            displayColors: false, padding: 12, cornerRadius: 8, titleMarginBottom: 6,
            backgroundColor: isDark ? '#1e293b' : '#0f172a', borderWidth: 1, borderColor: '#475569',
            titleFont: { family: font }, bodyFont: { family: font, size: 13 },
            callbacks: {
              title: items => points[items[0].dataIndex].date,
              label: ({ dataIndex }) => {
                const p = points[dataIndex];
                return `${num(p.litres)} ${liters}  ·  ${p.fills} ${fillsUnit}`;
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false }, border: { color: isDark ? '#475569' : '#cbd5e1' },
            ticks: { maxRotation: 0, autoSkipPadding: 12, padding: 6, color: muted, font: { family: font, size: 11 } },
          },
          y: {
            beginAtZero: true, border: { display: false, dash: [4, 4] },
            grid: { color: isDark ? '#334155' : '#e2e8f0', drawTicks: false },
            ticks: { maxTicksLimit: 5, padding: 8, color: muted, font: { family: font, size: 11 },
              callback: value => num(Number(value)) },
          },
        },
      },
      plugins: [{
        id: 'fuelValues',
        afterDatasetsDraw(chart) {
          const { ctx, chartArea } = chart;
          ctx.save();
          ctx.font = `600 11px ${font}`;
          ctx.fillStyle = ink;
          ctx.textAlign = 'center';
          let lastRight = -Infinity;
          chart.getDatasetMeta(0).data.forEach(({ x, y }, i) => {
            if (!points[i].litres) return;
            const text = num(points[i].litres);
            const half = ctx.measureText(text).width / 2;
            const center = Math.max(chartArea.left + half, Math.min(x, chartArea.right - half));
            if (center - half < lastRight + 6) return;
            ctx.fillText(text, center, y - 7);
            lastRight = center + half;
          });
          ctx.restore();
        },
      }],
    });
    return () => chart.destroy();
  }, [points, isDark, liters, fillsUnit]);

  return <canvas ref={canvas} aria-hidden="true" />;
}

// Polling the log recreates the entries array. Keep the user's tooltip open if the totals didn't change.
export default memo(FuelBars, (a, b) => a.points.length === b.points.length && a.points.every((p, i) =>
  p.date === b.points[i].date && p.litres === b.points[i].litres && p.fills === b.points[i].fills));
