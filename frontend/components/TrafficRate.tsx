import prettyBytes from 'pretty-bytes';

export default function TrafficRate({ value }) {
  if (value === null) return 'Collecting...';
  return (
    <span class="font-monospace">
      {prettyBytes(value, { binary: true })}
      /s
    </span>
  );
}
