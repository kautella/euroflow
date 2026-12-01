import { useEffect, useRef } from 'react';
import type { ComponentPropsWithRef, ReactNode } from 'react';
import { utc } from './client';

export function Brand() {
  return <div className="brand">
    <span className="brand-chip" aria-hidden="true">
      <span className="atomic-number">63</span>
      <span className="element-symbol">Ef</span>
      <span className="element-name">euroflow</span>
    </span>
    euroflow
  </div>;
}

export function Button({ appearance = 'standard', ...props }: ComponentPropsWithRef<'button'> & {
  appearance?: 'standard' | 'primary' | 'danger' | 'quiet';
}) {
  return <button type="button" className={`action ${appearance}`} {...props} />;
}

export function Field({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  return <div className="field"><label htmlFor={id}>{label}</label>{children}</div>;
}

export function Input(props: ComponentPropsWithRef<'input'>) {
  return <input className="entry" {...props} />;
}

export function Select(props: ComponentPropsWithRef<'select'>) {
  return <select className="entry" {...props} />;
}

export function Check({ label, ...props }: Omit<ComponentPropsWithRef<'input'>, 'type' | 'role'> & { label: string }) {
  return <label className="choice"><input {...props} type="checkbox" />{label}</label>;
}

export function Toggle({ label, ...props }: Omit<ComponentPropsWithRef<'input'>, 'type' | 'role'> & { label: string }) {
  return <label className="choice"><input {...props} type="checkbox" role="switch" className="switch" />{label}</label>;
}

export function Segments<T extends string>({ name, label, options, value, select }: {
  name: string; label: string; options: { value: T; label: string }[]; value: T; select: (value: T) => void;
}) {
  return <fieldset className="segments"><legend>{label}</legend><div>
    {options.map(option => <label key={option.value}>
      <input type="radio" name={name} checked={value === option.value} onChange={() => select(option.value)} />
      <span>{option.label}</span>
    </label>)}
  </div></fieldset>;
}

export function Pill({ tone, children }: { tone: 'ok' | 'warn' | 'error' | 'pending' | 'idle'; children: ReactNode }) {
  return <span className="pill" data-tone={tone}>{children}</span>;
}

export function Notice({ tone, children }: { tone: 'notice' | 'warning' | 'error'; children: ReactNode }) {
  return <div className="notice" data-tone={tone} role={tone === 'error' ? 'alert' : 'status'}>{children}</div>;
}

export function Card({ title, children }: { title: string; children: ReactNode }) {
  return <section className="card"><h2>{title}</h2>{children}</section>;
}

export function Heading({ path, title, action }: { path: string; title: string; action?: ReactNode }) {
  return <header className="page-title"><div><p className="path">/ {path}</p><h1>{title}</h1></div>{action}</header>;
}

export function GridTable({ label, columns, children }: { label: string; columns: string[]; children: ReactNode }) {
  return <div className="table-box" role="region" aria-label={label} tabIndex={0}><table>
    <thead><tr>{columns.map(column => <th scope="col" key={column}>{column}</th>)}</tr></thead>
    <tbody>{children}</tbody>
  </table></div>;
}

export function Confirm({ title, cancel, children }: { title: string; cancel: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return <dialog ref={ref} aria-labelledby="confirm-title" onCancel={event => {
    event.preventDefault();
    cancel();
  }}>
    <h2 id="confirm-title">{title}</h2>{children}
  </dialog>;
}

export function CodeBlock({ children }: { children: string }) {
  return <pre className="code-block"><code>{children}</code></pre>;
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

export function Readout({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt>{label}</dt><dd>{children}</dd></div>;
}

export function When({ value, zone }: { value: string; zone?: boolean }) {
  return <time dateTime={value}>{utc(value)}{zone ? ' UTC' : ''}</time>;
}
