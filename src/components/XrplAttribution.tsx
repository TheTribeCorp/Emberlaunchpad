import { ExternalLink } from 'lucide-react';

export function XrplAttribution() {
  return (
    <p className="xrpl-attribution">
      Data by{' '}
      <a href="https://xrpl.to" target="_blank" rel="noreferrer">
        xrpl.to
        <ExternalLink size={11} aria-hidden="true" />
      </a>
    </p>
  );
}
