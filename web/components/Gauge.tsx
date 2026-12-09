// Deviation gauge: where the quote sits against CoinGecko market value, on a compressed scale so the
// 3% threshold and a 60% poisoned quote both read clearly. Left of 0 = quote better than market.
const MIN = -500;   // bps: 5% better than market
const MAX = 6500;   // bps: 65% worse than market
const K = 60;       // log knee (bps)

const t = (bps: number) => Math.sign(bps) * Math.log1p(Math.abs(bps) / K);
const pos = (bps: number) => {
  const c = Math.min(MAX, Math.max(MIN, bps));
  return ((t(c) - t(MIN)) / (t(MAX) - t(MIN))) * 100;
};
const pct = (bps: number) => `${(Math.abs(bps) / 100).toFixed(Math.abs(bps) < 1000 ? 2 : 1)}%`;

export function Gauge({ deviationBps, maxDeviationBps }: { deviationBps: number; maxDeviationBps: number }) {
  const bad = deviationBps > maxDeviationBps;
  const zero = pos(0), thr = pos(maxDeviationBps), here = pos(deviationBps);
  const label = deviationBps === 0 ? "at market" : `${pct(deviationBps)} ${deviationBps > 0 ? "below" : "above"} market`;
  const ticks = [-500, 0, maxDeviationBps, 1000, 3000, 6000];
  return (
    <div className="gauge" role="img" aria-label={`Quote is ${label}. Block threshold: ${pct(maxDeviationBps)} below market.`}>
      <div className="gauge-top">
        <span>Quote value vs CoinGecko market value</span>
        <b className={bad ? "bad" : undefined}>{label}</b>
      </div>
      <div className="track">
        <div className="zone better" style={{ left: 0, width: `${zero}%` }} />
        <div className="zone safe" style={{ left: `${zero}%`, width: `${thr - zero}%` }} />
        <div className="zone block" style={{ left: `${thr}%`, right: 0 }} />
        <div className="thr" style={{ left: `${thr}%` }} />
        <div className={`marker-label${bad ? " bad" : ""}`} style={{ left: `${Math.min(94, Math.max(6, here))}%` }}>quote</div>
        <div className={`marker${bad ? " bad" : ""}`} style={{ left: `${here}%` }} />
      </div>
      <div className="ticks" aria-hidden>
        {ticks.map((b) => (
          <span key={b} className={b === maxDeviationBps ? "thr-l" : undefined} style={{ left: `${pos(b)}%` }}>
            {b === 0 ? "0" : b < 0 ? `+${b / -100}%` : `−${b / 100}%`}
          </span>
        ))}
      </div>
      <div className="gauge-legend">
        <span><i style={{ background: "rgba(127,207,159,.5)" }} />allowed band (≤ {pct(maxDeviationBps)} below)</span>
        <span><i style={{ background: "rgba(242,83,111,.55)" }} />blocked</span>
        <span><i style={{ background: "rgba(255,236,222,.18)" }} />better than market</span>
      </div>
    </div>
  );
}
