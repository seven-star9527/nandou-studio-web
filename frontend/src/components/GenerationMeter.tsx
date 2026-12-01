import './generation-meter.css';

export default function GenerationMeter({ label, value }: { label: string; value?: number }) {
  const progress = typeof value === 'number' && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : undefined;
  return <div className={progress === undefined ? 'generation-meter is-pending' : 'generation-meter'}
    role="progressbar" aria-label={label} aria-valuenow={progress === undefined ? undefined : Math.floor(progress * 100)}>
    <span aria-hidden="true" style={progress === undefined ? undefined : { transform: `scaleX(${progress})` }}/>
  </div>;
}
