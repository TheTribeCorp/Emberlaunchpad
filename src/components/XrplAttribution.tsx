import { ExternalLink } from 'lucide-react';

export function XrplAttribution({ className = '' }: { className?: string }) {
  return (
    <p className={`xrpl-attribution ${className}`.trim()}>
      Data by{' '}
      <a href="https://xrpl.to" target="_blank" rel="noreferrer">
        xrpl.to
        <ExternalLink size={11} aria-hidden="true" style={{ marginLeft: 3, verticalAlign: 'middle' }} />
      </a>
    </p>
  );
}
