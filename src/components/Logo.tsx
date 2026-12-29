import { Link } from 'react-router-dom';

export function EmberMark({ size = 32, className }: { size?: number; className?: string }) {
  return (
    <img
      src="/ember-logo.png"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={className ? `brand-emblem ${className}` : 'brand-emblem'}
    />
  );
}

export function Logo() {
  return (
    <Link to="/" className="brand" aria-label="Ember home">
      <span className="brand-mark">
        <EmberMark size={34} />
      </span>
      <span className="brand-word">
        ember<span className="brand-dot">.</span>
      </span>
    </Link>
  );
}
